# First-Run Local Model Setup Test Map

Verify the cold-start Linger Desktop first-run local model setup journey end to end across `Linux x64`, `macOS arm64`, and `Windows x64` (plus Web parity where applicable).

Every scenario below carries a permanent, stable Case ID (`SETUP-01` through `SETUP-12`) so baseline runs can be compared cell-by-cell against future releases or refactors.

Use the [shared execution and evidence rules](README.md).
Post-install model management, BYOK, Voice models, download resume, and network fault cases live in [Local Models and BYOK](local-models-and-byok.md).
Independent `localmodels` kit hot-swaps, rollback, and in-place inference engine upgrades live in [Decoupled Local Models Kit & In-Place Engine Upgrades](local-models-decoupled-upgrade.md).
Packaged installer signing, auto-updater, release-to-release upgrades, and OS permissions live in [Desktop Client and Local Installer](desktop-and-installer.md).

Authoritative references:

- [Desktop setup shell](../../../../apps/desktop/src/shell/setup.html) and [setup contract](../../../../apps/desktop/src/shared/setup.ts)
- [Desktop LocalServer and setup orchestration](../../../../apps/desktop/src/main/local-server.ts) and [SetupWindowModule](../../../../apps/desktop/src/main/setup-window.ts)
- [Local Installation setup planning and kit management](../../../../packages/local-installation/src/)
- [Local Installer CLI](../../../../apps/linger-installer/src/main.ts)
- [Desktop distribution pins](../../../../apps/desktop/distribution/)

## Platform applicability matrix

| Case ID    | Scenario                                                                                   | Web               | Linux x64 | macOS arm64 | Windows x64 | Primary automation / helper                                      |
| ---------- | ------------------------------------------------------------------------------------------ | ----------------- | --------- | ----------- | ----------- | ---------------------------------------------------------------- |
| `SETUP-01` | Cold-start launch, intro handoff, kit download, SHA-256 verification & sealing             | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `verify-local-client.mjs`        |
| `SETUP-02` | Hardware/VRAM/RAM/disk probe (`setup inspect`), Step 1 card & auto-pick                    | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `setup-plan.test.ts`             |
| `SETUP-03` | Step 2 model review, `#model-sheet` switch & custom install drive validation               | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `setup-page.test.ts`             |
| `SETUP-04` | Constrained / `blocked-now` / `unavailable` & Windows NVIDIA driver blocker                | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `driver-updater.test.ts`         |
| `SETUP-05` | Engine + recommended model download progress (`library download`/`load --jsonl`)           | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`                                   |
| `SETUP-06` | Mid-download switch-away (`Use Subscription or BYOK meanwhile`) & background handoff       | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `local-server.test.ts`           |
| `SETUP-07` | Mid-setup abnormal kill (`SIGKILL`/`taskkill /F`) -> lock release -> reopen & resume       | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `download-resume-cancel.test.ts` |
| `SETUP-08` | Offline / unreachable proxy at setup -> bounded error -> recovery & retry                  | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `verify-network-faults.mjs`      |
| `SETUP-09` | Skip local model via BYOK (3-field direct Pi) or Subscription path                         | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `setup-page.test.ts`             |
| `SETUP-10` | Completion screen (`Linger is ready`), Sign-in details, password change & main app handoff | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`                                   |
| `SETUP-11` | Post-setup on-disk state, Computer `Online`, Pi ready & starter-room local model reply     | Partial (Web SPA) | Required  | Required    | Required    | `verify-models-setup-live.mjs`                                   |
| `SETUP-12` | Post-setup Quit -> Reopen startup restore & `offline.html` `Set Up Again` recovery         | N/A               | Required  | Required    | Required    | `verify-models-setup-live.mjs`, `verify-sleep-quit.mjs`          |

## Isolation and launch contract

Never run first-run setup verification against a developer's real home or default app data directories:

- Allocate isolated directories per run:
  - `LINGER_HOME`: fresh empty directory (holds `desktop/local-server.json`, `instances/desktop/`, `runtime/localmodels/`, `tools/`).
  - `LINGER_DESKTOP_USER_DATA`: fresh empty directory (holds `config.json`, `computer/`, `logs/`).
  - `LINGER_BRIDGE_STATE_DIR`: fresh empty directory (isolates legacy migration checks).
  - `LINGER_NO_FOCUS=1`: keeps test windows from stealing OS focus.
- Platform-specific rules:
  - **macOS arm64:** Always allocate temporary roots under `/private/tmp/...` (resolved with `realpath`), never `/tmp/...`, because `localmodels` rejects symlinked runtime roots (`Unsafe runtime root`).
  - **Linux x64:** Run under `xvfb-run -a` when headless; inspect `nvidia-smi` first and set `CUDA_VISIBLE_DEVICES=<gpu_index>` to the GPU with the most free VRAM. On current Linux builds, unpacked kits are owner-writable (`0700`/`0600`); older sealed Linux fixtures and macOS kits use `0500`/`0400`, so run `chmod -R u+w <sandbox>` (or `verify-models-setup-live.mjs --mode cleanup-sandbox`) before deleting temporary sandboxes.
  - **Windows x64:** Run as a standard (non-Administrator) user with default Windows Defender enabled. Use a short sandbox path if Windows Long Paths are disabled. When driving a remote Windows host over OpenSSH (which executes in Session 0 and tears down `Start-Process` children via its Job Object on disconnect), launch the Electron GUI in an interactive console session (for example `Register-ScheduledTask -LogonType Interactive`), spawn headless helper servers detached (`Win32_Process.Create`), tunnel CDP over SSH port forwarding, and quit gracefully via CDP `Browser.close` so Electron executes `before-quit` (`stopReason="quit"`).
- Drive the Electron setup window (`app://setup/`) via `--remote-debugging-port=<free-port>`, `--lang=en-US` (plus `LANG=en_US.UTF-8` on POSIX hosts with non-English default locales so English selectors match deterministically), and `--force-prefers-reduced-motion` (reduces the intro delay from `2600 ms` to `1200 ms`). On non-English Windows hosts, Electron's `LanguageModule` reads `app.getPreferredSystemLanguages()` and renders `app://setup/` in the OS locale even when `--lang=en-US` is passed (while the Chromium Web SPA honors `--lang=en-US`); target stable DOM IDs (`#local-row`, `#model-sheet`, `#local-recheck`, `#local-install`, `#account-toggle`, `#open`) or bilingual selectors on `app://setup/`. Always allocate a fresh free CDP port on relaunch.
- Reusable live harness:

```bash
node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --help
```

## Test cases

### `SETUP-01` — Cold-start launch, intro handoff, kit download, SHA-256 verification & sealing

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/setup-window.ts`, `apps/desktop/src/shell/setup.html`, `packages/local-installation/src/localmodels-tool.ts`, `apps/desktop/distribution/*.json` (`localmodelsTool` `0.2.4rc6`).
- **Preconditions:** Packaged Desktop build verified against `SHA256SUMS.txt`; empty isolated `LINGER_HOME`, `LINGER_DESKTOP_USER_DATA`, and `LINGER_BRIDGE_STATE_DIR`; outbound network access (or pre-bundled kit archive via `LINGER_LOCALMODELS_TOOL_ARCHIVE`).
- **Procedure:**
  1. Launch Desktop with `--remote-debugging-port=<port>` and attach Playwright CDP to the `app://setup/` target.
  2. Observe `section[data-step="welcome"][data-stage="intro"]` (`#welcome-title` `"Welcome to Linger"`) auto-transition to `data-stage="choose"` (~2.6 s, or ~1.2 s with `--force-prefers-reduced-motion`).
  3. While inspection runs, confirm `.source-card[data-value="local"]` displays `"Checking this computer…"` (shimmer, no spinner, no internal tool names).
  4. Wait for kit bootstrap and `setup inspect` to finish.
- **Expected UI, backend & disk criteria:**
  - Setup opens automatically because `<userData>/config.json` has no `computerId` or `serverUrl`.
  - Pinned kit is extracted to `<LINGER_HOME>/tools/localmodels/<sha256>/` with sibling stamp `<LINGER_HOME>/tools/localmodels/<sha256>.verified.json`.
  - Kit directory and files satisfy platform protection rules: owner-writable `0700` dirs / `0600` non-executable files on current Linux builds (sealed `0500`/`0400` on macOS and legacy Linux fixtures; read-only `0400` + owner/SYSTEM DACL on Windows).
  - Tampering with a verified kit file causes `installedPinnedTool()` to fail closed with `LOCALMODELS_KIT_VERIFICATION_FAILED`.

### `SETUP-02` — Hardware/VRAM/RAM/disk probe, Step 1 card & auto-pick

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/local-server.ts` (`installer.js --home <home> --inspect`), `packages/local-installation/src/setup-plan.ts`, `packages/local-installation/src/setup-models.ts`, `apps/computer/local-daemon/internal/localmodels/setup_cli.go` (`linger-computer-daemon localmodels setup-inspect`), `setup.html` (`.source-card[data-value="local|byok|subscription"]`).
- **Preconditions:** `SETUP-01` reached `data-stage="choose"`.
- **Procedure:**
  1. Observe `.source-card[data-value="local"]`, `.source-card[data-value="byok"]` (`"Your API key"`), and `.source-card[data-value="subscription"]` (`"ChatGPT or Claude plan"`).
  2. Verify which radio card is preselected by recommendation advice.
  3. Before the probe completes (on a fresh cold run), click another card (e.g. `byok`) and verify arriving probe results never overwrite the user's explicit selection.
- **Expected UI, backend & disk criteria:**
  - On supported hardware with sufficient free GPU/unified memory and disk, Local card subtitle transitions to `"{model} · {engine} · On this computer"` (or `"{model} · On this computer"`) and auto-selects `"local"` (unless a signed-in Subscription runtime already exists, in which case `"subscription"` is preselected; `"byok"` is never auto-selected).
  - Step 1 also renders `"Continue"` (`#source-continue`). The `"Connect to an existing server"` link (`#get-started[data-go="server"]`) is hidden on local-capable hosts, and `[data-go="server"]` matches two DOM nodes in `setup.html`; use a visible-scoped locator (`[data-go="server"]:visible`) rather than bare `[data-go="server"]`.
  - Selecting `"local"` or `"byok"` triggers `local.pi.prewarm` in the background (`BundledPiPrewarmModule`).

### `SETUP-03` — Step 2 model review, `#model-sheet` switch & custom install drive validation

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `setup.html` (`data-stage="settings"`, `#local-row`, `#model-change`, `#model-sheet`, `#model-list`, `#location-row`, `#location-change`, `#location-reset`), `apps/linger-installer/src/main.ts` (`--inspect-target`, `--check-local-model`).
- **Preconditions:** Eligible local-model host on Step 1.
- **Procedure:**
  1. Select `.source-card[data-value="local"]` and click `#source-continue`.
  2. Inspect `#local-row` (clean model name, engine/fidelity/recommended badges, baseline savings, Quality/Speed/Context tiles, split GPU VRAM + System RAM bars).
  3. Click `#model-change` (`"Change"`) to open `#model-sheet`, pick an alternate catalog entry `.mrow[data-library]`, and verify `--check-local-model` re-validates fit/disk/ports.
  4. Where a secondary drive/mount or unwritable directory is testable, exercise `#location-change` (`"Change…"`): pick an unwritable or undersized folder first, then pick a valid custom folder, and test `#location-reset` (`"Reset"`).
- **Expected UI, backend & disk criteria:**
  - Choosing a non-default folder re-runs `--inspect-target <selectedHome>` while keeping the `localmodels` kit cache in `<defaultHome>/tools/localmodels/`.
  - An unwritable or undersized (`< 6 GiB + model budget`) folder surfaces an inline error in `#location-row` and keeps `#local-install` disabled until fixed or reset. On Windows, symlink/junction-parented rejection (`UNSAFE_PARENT_LINK`) is enforced in the Electron main process (`LocalServerManager` -> `windowsPrivateLocation` in `apps/desktop/src/main/local-server.ts`) before spawning `installer.js --inspect-target`; invoking `installer.js --inspect-target` directly from CLI on a junction returns exit `0` unless validated through Desktop's main-process folder check.
  - Clicking `#source-back` (`"Back"`) returns cleanly to Step 1 preserving state.

### `SETUP-04` — Constrained / `blocked-now` / `unavailable` & Windows NVIDIA driver blocker

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `packages/local-installation/src/setup-plan.ts`, `apps/desktop/src/main/driver-updater.ts`, `setup.html` (`#plan-line`, `#local-error`, `#plan-why`, `#local-driver-status`, `#local-recheck`, `#local-driver-install`, `#local-driver-action`, `#local-driver-guide`).
- **Preconditions:** Host with memory currently held by another process (`blocked-now`), unsupported GPU (`unavailable`), or outdated NVIDIA driver on Windows (`cuda-driver-update-required` / `cuda-driver-version-unknown`). (Mark `verified-unreachable` with exact hardware prerequisite if the test host cannot produce a specific blocker state; complement with `setup-plan.test.ts` and `driver-updater.test.ts`.)
- **Procedure:**
  1. For `blocked-now`: occupy GPU/RAM below required headroom, open Setup, verify Local card displays `"On hold"` with free vs required memory and `#local-recheck` (`"Check again"`), and Subscription is preselected. Free the memory and click `#local-recheck`.
  2. For `unavailable`: verify Local card displays `"Not available here"` with actionable reason (`no-supported-gpu`, `insufficient-memory`, `disk-space-required`) and BYOK/Subscription remain selectable.
  3. For Windows outdated NVIDIA driver: verify `#local-driver-install` (`"Install driver update"`, GeForce RTX auto-install path) or `#local-driver-action` (`"Open NVIDIA App"` / `"Download NVIDIA driver"`) + `#local-driver-guide` (`"Upgrade guide"`), and confirm focus-back auto-recheck.
- **Expected UI, backend & disk criteria:**
  - `blocked-now` transitions cleanly to `ready` after freeing memory and clicking `"Check again"` without relaunching Desktop.
  - Windows auto-installer verifies NVIDIA Authenticode signature and persists `pendingDriverUpdate` across reboot in `<userData>/config.json`.

### `SETUP-05` — Engine + recommended model download progress

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `packages/local-installation/src/local-models.ts` (`prepareLocalModels`), `setup.html` (`section[data-step="installing"]`, `#installing-bar`, `#installing-fill`, `#installing-step`), `setup.messages.ts`.
- **Preconditions:** Step 2 with an eligible local model selected and valid install location.
- **Procedure:**
  1. Click `#local-install` (`"Install"`).
  2. Observe `section[data-step="installing"]` progress across stages (`node` -> `source` -> `services` -> `local-models` -> `runtime` -> `account` -> `agents`).
  3. Inspect installer job logs / `local-models` JSONL events during download and load.
- **Expected UI, backend & disk criteria:**
  - `#installing-bar` (`role="progressbar"`) advances smoothly without premature timeout.
  - `#installing-step` displays clean stage copy (`"Downloading {model}"` / `"Downloading the local model"` / `"Downloading {engine} engine"`) without raw byte-size clutter or broken wrapping, while underlying `LocalServerStatus.transfer` and `library download --jsonl` / `library load --jsonl` carry monotonic `downloaded_bytes`, `total_bytes`, `speed_bytes_per_sec`, and `eta_seconds`.
  - `<LINGER_HOME>/runtime/localmodels/plan.json` (`linger.local-model-plan/v1`) is written (legacy `plan-inputs.json`, `binding.json`, `stack apply`, and Bifrost are no longer created on current builds).

### `SETUP-06` — Mid-download switch-away (`Use Subscription or BYOK meanwhile`) & background handoff

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/local-server.ts` (`leaveLocalModel`), `apps/desktop/src/main/setup-sources.ts` (`BackgroundModel`), `setup.html` (`#local-model-leave button[data-leave="choose"]`, `#model-behind`).
- **Preconditions:** Active local model download in `SETUP-05` (`section[data-step="installing"]`).
- **Procedure:**
  1. While the local model download is actively advancing (> 1% and < 90%), click **`"Use Subscription or BYOK meanwhile"`** (`#local-model-leave button[data-leave="choose"]`).
  2. Inspect Step 1 Local card subtitle and switch to Step 2 of **BYOK** or **Subscription**.
  3. Confirm `#model-behind` badge and `#local-install` label, and verify background download process status.
- **Expected UI, backend & disk criteria:**
  - Active installer job cancels cleanly (`POST /api/jobs/:id/cancel`), and Desktop hands off weight download to `BackgroundModel` (`installer.js --download-local-model <libraryId>`).
  - Step 1 Local card shows `"Downloading · {percent}%"`; Step 2 of BYOK/Subscription displays `"Local model {percent}%"` (`#model-behind`) and changes the primary button to `"Continue setup"`.
  - Proceeding with BYOK or Subscription finishes setup cleanly without waiting on the local model download.

### `SETUP-07` — Mid-setup abnormal kill (`SIGKILL`/`taskkill /F`) -> lock release -> reopen & resume

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `packages/local-installation/src/instance.ts` (`operation.sqlite` exclusive lock), `packages/local-installation/src/download.ts` (`.part` HTTP Range resume), `apps/linger-installer/src/server/jobs.ts`.
- **Preconditions:** Fresh sandbox; start local-model setup (`SETUP-05`) and wait until model/asset bytes are actively written on disk.
- **Procedure:**
  1. Record PIDs and inspect partial files and sizes under `<LINGER_HOME>/runtime/localmodels/models/` (and any `.part` files).
  2. Force-kill the Desktop app (`kill -9 <appPid>` on POSIX; `taskkill /F /PID <appPid>` on Windows) mid-download.
  3. Verify `config.json` still lacks `computerId` and `operation.sqlite` does not stay permanently locked once worker exits.
  4. Relaunch Desktop against the exact same `LINGER_HOME` and `LINGER_DESKTOP_USER_DATA` with a **new** `--remote-debugging-port`.
  5. Re-select Local model (or attach if the detached installer job continued) and complete installation.
- **Expected UI, backend & disk criteria:**
  - Desktop reopens cleanly into Setup (or re-attaches to the active matching setup job without throwing an unrecoverable `INSTANCE_BUSY` or `gateway-port-in-use` error).
  - Existing partial bytes on disk are preserved and reused instead of restarting from 0 when resuming, and final installation completes cleanly.

### `SETUP-08` — Offline / unreachable proxy at setup -> bounded error -> recovery & retry

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/local-server.ts` (proxy resolution & `LINGER_SYSTEM_HTTPS_PROXY`), `setup.html` (`#local-error`, `#plan-why`, `#installing-error`, `#install-back`, `#report-issue`), `scripts/verify-network-faults.mjs`.
- **Preconditions:** Fresh sandbox (either before kit download or before model download). Point `HTTPS_PROXY`/`HTTP_PROXY` at an unreachable local port or `verify-network-faults.mjs --mode proxy` set to `offline`.
- **Procedure:**
  1. Launch Setup or trigger Install while outbound network is blocked/broken.
  2. Observe timeout/failure UX (`#local-error` / `#plan-why` `"Couldn't check this computer"` + `#local-recheck`, or `#installing-error` + `#install-back` + `#report-issue`).
  3. Restore valid network / unset broken proxy (or set fault proxy to `pass`) and click `#local-recheck` / `#install-back` -> retry Install.
- **Expected UI, backend & disk criteria:**
  - Setup never hangs indefinitely with a stuck spinner; failure surfaces an actionable message plus **`Back to choices`** and **`Report issue`** (`Save Diagnostics` / `Send Diagnostics`).
  - Restoring network and retrying recovers cleanly in the same sandbox without deleting `LINGER_HOME`.

### `SETUP-09` — Skip local model via BYOK (3-field direct Pi) or Subscription path

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `setup.html` (`simpleByok`, `#byok-fields`, `#byok-url`, `#byok-key`, `#byok-model`, `#byok-status`; `.choice.runtime[data-runtime="claude|codex"]`), `packages/local-installation/src/byok-source.ts`.
- **Preconditions:** Fresh sandbox; ephemeral loopback OpenAI-compatible endpoint (for deterministic BYOK test, clearly marked as simulated endpoint in evidence) or real provider key.
- **Procedure:**
  1. On Step 1, pick **BYOK** (`data-value="byok"`) -> click `#source-continue`. Verify it never waits on hardware probe and offers no local model download.
  2. Enter an invalid API key and click `#local-install` -> verify quiet `local.byok.check` fails inline in `#byok-status` without starting install.
  3. Enter valid URL, key, and model -> click `#local-install` and wait for `Linger is ready`.
  4. Separately inspect **Subscription** (`data-value="subscription"`) Step 2: confirm only Claude Code and Codex are listed (Pi hidden) and `#local-install` stays disabled until one is signed in.
- **Expected UI, backend & disk criteria:**
  - BYOK setup writes `<LINGER_HOME>/runtime/localmodels/state/model-source.json` (`mode: "byok"`, `runtime: "pi"`) and owner-only `byok.json` (`0600` / owner+SYSTEM DACL), downloads zero local model weights, and starts zero Bifrost processes.

### `SETUP-10` — Completion screen (`Linger is ready`), Sign-in details, password change & main app handoff

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `setup.html` (`section[data-step="ready"]`, `#open`, `#account-toggle`, `#account-body`, `#account-copy-email`, `#account-show`, `#account-copy`, `#account-change-open`, `form#account-change`, `#account-new-password`, `#account-new-save`, `#account-new-cancel`), `apps/desktop/src/main/setup-window.ts` (`finish`).
- **Preconditions:** Installation in `SETUP-05` or `SETUP-09` reached `localServer.phase === "ready"`.
- **Procedure:**
  1. Verify `section[data-step="ready"]` shows `"Linger is ready"` and `"Sign-in details"` (`#account-toggle`) is collapsed by default.
  2. Expand `#account-toggle`: confirm default email is `admin@gmail.com`, test `#account-copy-email`, `#account-show`, and `#account-copy` (verify password is masked by default).
  3. Click `#account-change-open` (`"Change password"`) to reveal `form#account-change` (`#account-new-password`, `#account-new-save`, `#account-new-cancel`): verify a too-short password is rejected inline; optionally save a valid password and verify `local-account.json` stays owner-private (`0600` / owner DACL).
  4. Click `#open` (`"Open Linger"`).
- **Expected UI, backend & disk criteria:**
  - Setup window closes and preloaded main window (`windows.preloadAuthenticated`) appears signed in with zero manual login prompt.
  - Passwordless HMAC sign-in (`POST /v0/local/identity` + `POST /v0/local/session`) succeeds; no credentials are printed to logs.

### `SETUP-11` — Post-setup on-disk state, Computer `Online`, Pi ready & starter-room local model reply

- **Platforms:** `Web` (connecting to Desktop local origin), `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/local-server.ts` (`#awaitAgents`), `apps/desktop/src/main/enrollment.ts`, `apps/computer/local-daemon/internal/localmodels/pi_profile.go`.
- **Preconditions:** Completed `SETUP-10` with a real local model installed.
- **Procedure:**
  1. Inspect on-disk state under `LINGER_HOME` and `LINGER_DESKTOP_USER_DATA`.
  2. Verify `GET /v0/tenants/{tenantId}/local-computers` reports this Computer `status: "online"` with `pi` ready.
  3. Open **Settings → Models** and verify `mode: "local"`, loaded model row reads `Running` and offers no `Use`.
  4. Open Another Me's Direct Room (`Linger`), send a short prompt containing a unique marker (e.g., `Reply with exact token SETUP11-OK`), wait for the Agent reply, and verify the persisted reply after a fresh browser reload.
- **Expected UI, backend & disk criteria:**
  - Files exist with owner-only permissions: `<LINGER_HOME>/desktop/local-server.json`, `<userData>/config.json` (`computerId`, `localServer: true`, `preferredRuntime: "pi"`), `<userData>/computer/credential.json`, `<LINGER_HOME>/runtime/localmodels/plan.json`, `<LINGER_HOME>/runtime/localmodels/state/model-source.json`, and `<stateDir>/pi-home/.pi/agent/models.json` containing `localmodels-lib-<slug>`.
  - Real reply is persisted in Room history and readable after reload (not merely an echo or simulated stub).

### `SETUP-12` — Post-setup Quit -> Reopen startup restore & `offline.html` `Set Up Again` recovery

- **Platforms:** `Linux x64`, `macOS arm64`, `Windows x64`
- **Source & contracts:** `apps/desktop/src/main/index.ts` (`before-quit`), `apps/desktop/src/main/local-server.ts` (`stopLocalModelsOnQuit`, `stopLocalServicesOnQuit`), `apps/computer/local-daemon/internal/localmodels/{lifecycle_stop.go,lifecycle_restore.go}`, `apps/desktop/src/shell/offline.html`.
- **Preconditions:** Running post-setup Desktop from `SETUP-11` with an active loaded local model.
- **Procedure:**
  1. Record engine, daemon, PostgreSQL, TeamHub, and node-services PIDs + GPU VRAM / RAM baseline.
  2. Trigger graceful Quit (tray/menu/SIGTERM — not `kill -9`).
  3. Confirm all processes under `LINGER_HOME` / `LINGER_DESKTOP_USER_DATA` exit and GPU VRAM returns to baseline; inspect `<userData>/logs/desktop-*.log`, `<LINGER_HOME>/installer/quit-stop.log`, and `<LINGER_HOME>/runtime/localmodels/resume-models.json`.
  4. Relaunch Desktop with the same isolated dirs and a fresh CDP port; verify it resumes directly into the main window (never re-entering setup), restores the loaded local model automatically via Go daemon `StartStartupRestore` (clearing `resume-models.json` once settled), and answers a fresh Room prompt.
  5. Separately verify `offline.html?failed=...` (`Try Again`, `Show Logs`, `Save Diagnostics`, and `Set Up Again` confirmation returning to Welcome while preserving instance data).
- **Expected UI, backend & disk criteria:**
  - On builds with Go daemon lifecycle ownership (post-`b65acfe68`), Desktop stops local models via `linger-computer-daemon localmodels stop` before stopping `ComputerDaemon` and then runs `installer.js --stop --skip-localmodels --instance desktop`. (Older `0.2.1` builds run localmodels stop inside `installer.js --stop`; record build SHA when comparing.)
  - Zero orphan engine, speech/TTS sidecar, daemon, or service processes remain after Quit, and zero duplicate listeners appear after Reopen.

## Automated checks to reuse

- Desktop setup, resume & driver updater unit tests:
  `pnpm --filter @linger/desktop exec vitest run src/main/distribution.test.ts src/main/setup-command.test.ts src/main/local-server.test.ts src/main/local-server-resume.test.ts src/main/driver-updater.test.ts src/shell/setup-page.test.ts`
- Local installation kit, setup planning & download resume tests:
  `pnpm --filter @linger/local-installation exec vitest run src/setup-plan.test.ts src/localmodels-tool.test.ts src/localmodels-active.test.ts src/local-models.test.ts src/download.test.ts src/download-resume-cancel.test.ts src/byok-source.test.ts`
- Installer CLI, resume, stop & validation tests:
  `pnpm --filter @linger/linger-installer exec vitest run src/main.test.ts src/server/validation.test.ts src/server/resume.test.ts src/server/stop.test.ts`
- Cross-platform live loopback & deterministic local client proof:
  `node .agents/skills/verify-linger/scripts/verify-local-client.mjs`
- Cross-platform live Setup + Models harness:
  `node .agents/skills/verify-linger/scripts/verify-models-setup-live.mjs --help`
