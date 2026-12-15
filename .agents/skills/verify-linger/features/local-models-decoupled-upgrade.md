# Decoupled Local Models Kit & In-Place Engine Upgrades

Verify independent `localmodels` kit updates (hot-swapping the pinned Python kit without a Linger Desktop Shell release) and in-place inference engine upgrades (upgrading `llama.cpp` / `polystrata` binaries for already-downloaded models without re-downloading weights or restarting Linger) across Go Daemon, Local Installation, TeamHub, Agent Service, and Web **Settings › Models**.

Use the [shared execution and evidence rules](README.md).
General Local Models setup, model downloads, BYOK switching, and sleep/quit behavior live in [Local Models and BYOK](local-models-and-byok.md).
Desktop Shell and V2 split-bundle updates live in [Desktop Client and Local Installer](desktop-and-installer.md#auto-updater-v2-split-bundle-updates-and-in-place-upgrade).

Authoritative references:

- [Local Inference](../../../../docs/local-inference.md)
- [Local Models contract](../../../../contracts/openapi/components/local-models.yaml)
- [Shared manifest test vectors](../../../../contracts/fixtures/localmodels-manifest-vectors.json)
- [Go Daemon kit & engine upgrade implementation](../../../../apps/computer/local-daemon/internal/localmodels/)
- [TypeScript active-kit resolver](../../../../packages/local-installation/src/localmodels-active.ts)
- [Web kit update & engine upgrade UI](../../../../apps/web/src/features/local-models/)

## Architecture, feature gates, and security invariants

Decoupled upgrades split Linger's release cadence from `simplex-localmodels` and its inference engines:

1. **Two-tier kit resolution (`bundled` vs `active`):**
   - Linger ships a bundled `localmodels` kit pinned in `apps/desktop/distribution/*.json` (`0.1.0.dev111` at baseline), recorded in `<home>/tools/localmodels/bundled.json`.
   - Independent kit updates download, verify, unpack, smoke-test, migrate, and atomically activate a newer signed kit into `<home>/tools/localmodels/active.json` (`0600` POSIX / owner+SYSTEM ACL Windows) and update `computer/config.json` (`local_models.python`, `local_models.module_directory`).
   - Both Go (`internal/localmodels/kit_active.go`, `tool_handle.go`) and TypeScript (`packages/local-installation/src/localmodels-active.ts`) resolve the effective kit via `ResolveEffectiveKit` / `resolveEffectiveToolSource`:
     - If `active.json` exists, parses cleanly, matches the current platform, passes Ed25519 signature verification against the embedded public key, satisfies `bundled_version < active_version`, and passes binary SHA-256 verification, `active` wins (`origin: "active"`).
     - If `active.json` is missing, corrupt, tampered, mismatched, or superseded by a Desktop Shell upgrade where `bundled_version >= active_version`, resolution fails closed to `bundled` (and retires obsolete `active.json` automatically on Shell upgrade).
   - `ToolHandle` (`internal/localmodels/tool_handle.go`) reference-counts live kit invocations so an active `Swap()` switches subsequent calls to the new kit immediately while in-flight commands drain safely on the previous kit without restarting the Go Computer Daemon or killing running `llama-server` / `polystrata` inference processes.
2. **Protocol negotiation & version floors:**
   - Agent Service enforces Computer version `>= 0.76.0` for `local_models_engine_upgrade` (`apps/node-services/src/agent/runner-gateway/local-computer-management.ts`), and `runner.welcome` negotiates `service_features`: `local_models_kit_update` and `local_models_engine_upgrade`. Older Agent Services that do not announce those features never receive `engine_update` fields or kit-update payloads.
   - Public Web APIs (owner-only mutations; non-owner Tenant members get read-only redacted status and `403`):
     - `GET /v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update`
     - `POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update/actions` (`action`: `check`, `apply`, `rollback`, `dismiss`; optional `channel` and `force_retry` on `check`/`apply`)
     - `POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions` with `action: "upgrade_engine"` (optional `defer_until_idle: true` or `force_terminate: true`) and `action: "cancel"` (cancels `waiting_for_idle` or staging)
   - Local Daemon CLI (`linger-computer-daemon localmodels update`):
     - Flags: `--status`, `--check`, `--apply`, `--rollback`, `--dismiss`, `--channel next|stable`, `--feed-url <https://...>`, `--force-retry`, `--offline`, `--config <path>`, `--json` (plus `--timeout`, `--daemon-state-dir`, `--tools-root`, `--state-dir`, `--base-dir`, `--python`, `--module-dir`).
     - Exit codes: `0` success, `1` runtime/verification/policy error, `2` invalid flags/usage.
     - When the Daemon is running, the CLI delegates through the local control socket (`delegated: true`) so daemon state, SSE invalidations, and CLI output remain coherent; when the Daemon is stopped, it runs standalone against `--config`.
3. **Fail-closed cryptographic & network security invariants:**
   - **Hardcoded Ed25519 trust anchor:** Manifest signatures verify exclusively against the compiled-in public key (`localmodels-ed25519-2026-01`, Schema v2, canonical JSON matching `contracts/fixtures/localmodels-manifest-vectors.json`). Production binaries expose **zero** environment-variable overrides for public keys, signature bypass, or loopback feed URLs.
   - **Strict feed URL guard:** `--feed-url` and manifest download URLs require HTTPS (`http://` is rejected with exit code `2` on CLI flags or `invalid_feed_url` at fetch time) and block loopback, link-local, metadata, multicast, and private RFC 1918/ULA addresses (`internal/localmodels/kit_manifest.go`, `kit_updater.go`).
   - **Feed resolution order:** R2 CDN channel pointer (`https://releases.heylinger.com/cli/localmodels/channels/<channel>/manifest.json`) → npm registry dist-tag fallback (`@simplexai/localmodels/<channel>`, ordered by region preference) → direct signed release manifest (`https://releases.heylinger.com/cli/localmodels/<version>/manifest.json`).
   - **Compatibility & rejection guards:** Manifests with `minLingerVersion > LINGER_APP_VERSION` report `state: "incompatible"` (`incompatible_linger_version`) and refuse `--apply` (exit `1`). Manual rollback writes `<home>/tools/localmodels/rejected.json` (`<version>:<sha256>:manual_rollback`) so normal checks suppress re-offering that exact build until `--force-retry` or a newer version arrives.
   - **Error & path redaction:** Non-owner `GET .../kit-update` sets `viewer_is_owner: false` and omits `status.error_message` and host paths; non-owner `POST .../kit-update/actions` returns `403 LOCAL_MODELS_KIT_ACTION_FORBIDDEN`, and non-owner `upgrade_engine` returns `403 LOCAL_MODEL_ACTION_FORBIDDEN`.

## Automated checks to reuse first

Run the cross-platform helper (`node .agents/skills/verify-linger/scripts/verify-local-client.mjs`) or run the focused unit and integration suites directly:

| Scope                                                  | Focused command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go Daemon kit manifest, active resolver, updater & CLI | `(cd apps/computer/local-daemon && go test -count=1 ./internal/localmodels -run 'Test.*(Kit\|Active\|Manifest\|Smoke\|Unpack\|ToolHandle\|EngineUpgrade)' && go test -count=1 ./cmd/linger-computer-daemon ./internal/linger/control -run 'Test(RunLocalModels\|ResolveStartupLocalModels\|ReconcileStartupLocalModels\|BuildDaemonKitUpdater\|ServerLocalModels)' && go test -count=1 ./internal/daemon ./internal/computerconfig -run 'Test.*(LocalModelsKit\|EngineUpdate\|UpgradeEngine\|UpdateLocalModelsTool)')` |
| TypeScript active-kit resolver & shared vectors        | `pnpm --filter @linger/local-installation exec vitest run src/localmodels-active.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Agent Service kit-update & engine-upgrade gateway/HTTP | `pnpm --filter @linger/node-services exec vitest run --project agent tests/agent/runner-gateway/runner-local-models-kit.test.ts tests/agent/runner-gateway/runner-gateway-local-models.test.ts tests/agent/executor/http/local-computer-models-http.test.ts`                                                                                                                                                                                                                                                           |
| TeamHub kit-update & engine-upgrade handlers           | `make -C apps/teamhub test` (`internal/app/handlers_local_models_kit_test.go`, `internal/app/handlers_local_models_test.go`)                                                                                                                                                                                                                                                                                                                                                                                           |
| Web kit banner, Details modal & engine upgrade UI      | `pnpm --filter @linger/web test src/features/local-models/local-models-kit-update.test.tsx src/features/local-models/local-model-engine-upgrade.test.tsx src/features/local-models/local-models-page.test.tsx`                                                                                                                                                                                                                                                                                                         |

## Suite A: Independent `localmodels` kit update, hot-swap, rollback, and security

**Setup:** An isolated real Linger stack (PostgreSQL, TeamHub, Node Services, production Web, and Go Computer Daemon with a local model loaded and answering in a Room), an owner account plus a second non-owner Tenant member account, and a signed newer `localmodels` release reachable over HTTPS (e.g. `0.1.0.dev114` vs bundled `0.1.0.dev111`). Do not touch `~/.linger`, `~/.simplexai`, or public release pointers.

### A1 — Update discovery, Details section, banner, and delegated CLI

1. Open **Settings › Models** as the owner and click **Details** to open `"{Computer Name} details"`. Confirm the engine update control offers only **Check for updates** (no version, origin badge, or **Update** before a check).
2. Trigger a check (UI **Check for updates**, which stays **Checking…** until the Daemon reports a newer snapshot and then offers **Update**, `POST .../kit-update/actions` `{"action":"check"}`, or `linger-computer-daemon localmodels update --check --json`). Confirm zero kit tarball download occurs during check and `<section aria-label="Local models engine update" data-kit-update-banner="available">` appears showing the target version, download size, and engine delta (e.g. `llama.cpp b12977`).
3. Run `linger-computer-daemon localmodels update --status --json` against the running Daemon's `--config` and confirm `delegated: true`, `state: "available"`, and matching target version (`available_version`).

### A2 — Zero-restart hot-swap while a model is loaded and answering

1. Record the running Go Computer Daemon PID and the active inference engine (`llama-server` / `polystrata`) PID before updating.
2. Click **Update** on the kit update banner (or run `--apply`). Observe monotonic state transitions (`available` → `downloading` → `verifying` → `activating` → `up_to_date`) via `data-kit-update-banner` and `GET .../kit-update`.
3. Immediately after reaching `up_to_date`, verify:
   - The Go Computer Daemon PID and loaded `llama-server` PID are **unchanged** (zero restart, zero model reload interruption).
   - `<home>/tools/localmodels/active.json` exists with mode `0600` (POSIX) / owner+SYSTEM ACL (Windows), `bundled.json` records the original bundled kit, and `computer/config.json` updates `local_models.python` and `local_models.module_directory` to the newly verified kit SHA-256 directory.
   - **Details** offers **Check for updates** again and no rollback control; a check reports **Up to date**.
   - Sending a new Room prompt to the Agent on the loaded local model succeeds immediately on the still-running engine.
   - Inspect `computer-daemon.log` for `localmodels.kit_migrate` outcomes (record any `kit_migrate.failed` warning honestly as a defect rather than ignoring it).

### A3 — Restart persistence, API rollback, `rejected.json`, and `--force-retry`

1. Restart only the Go Computer Daemon (`active` kit must persist across restart: `origin: "active"`, updated version retained).
2. Roll back through the API (`POST .../kit-update/actions` `{"action":"rollback"}`); Web offers no rollback control.
3. Verify:
   - The active kit reverts to `origin: "bundled"`, `active.json` is deleted, `rejected.json` records `<version>:<sha256>:manual_rollback`, the banner enters `data-kit-update-banner="rolled_back"`, and the loaded local model stays `loaded`.
   - A subsequent normal `--check` returns `state: "up_to_date"` (suppressed by `rejected.json`) without re-offering the rejected build.
   - Running `--apply --force-retry` (or `POST .../kit-update/actions` with `force_retry: true`) clears the suppression and re-activates the signed kit cleanly.

### A4 — Security, incompatibility, non-owner auth, corruption, and Shell retirement

1. **Non-owner boundary:** As a non-owner Tenant member, verify `GET .../kit-update` returns `200` with `viewer_is_owner: false` and no raw error detail, the kit update banner is hidden in Web UI, `POST .../kit-update/actions` returns `403 LOCAL_MODELS_KIT_ACTION_FORBIDDEN`, and `POST .../local-models/{modelId}/actions` with `upgrade_engine` returns `403 LOCAL_MODEL_ACTION_FORBIDDEN`.
2. **Feed URL & signature guards:** Confirm `--feed-url http://127.0.0.1:8080/manifest.json` exits `2`, `--feed-url https://127.0.0.1:8443/manifest.json` fails closed (`invalid_feed_url`, exit `1`), and a tampered `active.json` (1-byte flip in signature or digest) fails closed to `bundled` on resolution without executing the tampered kit.
3. **Incompatible Linger version:** Run `--check` and `--apply` with `LINGER_APP_VERSION` lower than the manifest's `minLingerVersion` (e.g. `0.1.12` vs `0.2.2`): confirm `state: "incompatible"`, `incompatible_linger_version`, and `--apply` exits `1` without activating.
4. **Shell upgrade retirement:** With `active.json` pointing to version `V`, simulate a Desktop Shell upgrade whose bundled kit is `>= V` and confirm `ResolveEffectiveKit` returns `origin: "bundled"` and deletes the now-obsolete `active.json`.

## Suite B: In-place inference engine upgrade, busy handling, rollback, and prune

**Setup:** Continue from Suite A with the updated kit active (providing a newer engine build such as `llama.cpp b12977` while a downloaded/loaded model currently runs on an older build such as `b11370`), on a GPU/unified pool with enough free memory for the target engine build. Record the exact model weight file paths, inodes, sizes, and `mtime` before upgrading, plus the running engine's port and API key hash.

### B1 — Drift detection and Web UI affordances

1. Run `localmodels library upgrade-check --json` and `GET .../local-models`: confirm `engine_update.available: true`, `upgradeable: true`, `reuses_weights: true`, current vs target engine versions (`b11370` → `b12977`), and accurate `download_bytes`.
2. In **Settings › Models**, confirm the collapsed model row shows `<span data-engine-upgrade-dot="true">` and expanding the row renders `[data-engine-upgrade-available="true"]` with **Engine update**, version delta (`b11370 → b12977`), `"Model weights are preserved (no re-download)."`, and CTA **Upgrade to `<version>`** (when `download_bytes > 0`, showing download size) or **Restart to update** (when `download_bytes === 0`, engine already cached).

### B2 — Active-inference busy modal, `defer_until_idle`, cancel, auto-resume, and zero weight re-download

1. Start a long Room generation on the loaded model, then click **Upgrade to `<version>`** / **Restart to update** while the Run is active.
2. Confirm `UpgradeEngineDialog` opens (`"{Model} is answering a reply"`) listing the active Agent and offering **Stop active tasks & upgrade now** (`force_terminate: true`) and **Upgrade after current reply** (`defer_until_idle: true`).
3. Choose **Upgrade after current reply** → confirm `[data-engine-upgrade-state="waiting_for_idle"]` appears with **Cancel**. Click **Cancel** before the reply finishes and confirm `waiting_for_idle` clears cleanly while the active Run completes undisturbed.
4. Start a second Run and choose **Upgrade after current reply** again without canceling. Confirm:
   - The active Run finishes undisturbed first.
   - Immediately on idle, the upgrade advances automatically through `[data-engine-upgrade-state="staging"]` (downloading/extracting the engine if uncached) and `[data-engine-upgrade-state="restarting"]`, then reaches `loaded` on the new engine version (`llama.cpp b12977 · CUDA` / `Metal`).
   - Model weight files keep identical paths, inodes, byte sizes, and modification timestamps (zero weight re-download).
   - Engine loopback port and API key hash remain unchanged.
   - A fresh Room prompt after the upgrade delivers a real reply on the new engine build (record measured `tokens_per_second` before/after).

### B3 & B4 — `force_terminate`, `engine override`, and Phase 3 auto-rollback

1. Use `localmodels engine override set llama.cpp --version b99999 --archive <bad-stub.tar.gz>` (which writes `<home>/runtime/localmodels/engine-overrides.json` with mode `0600`) to register a broken engine build that exits non-zero during Phase 3 startup health verification. Confirm `engine_update` surfaces `b99999`.
2. Start an active Room Run on the loaded model, click **Upgrade**, and in `UpgradeEngineDialog` choose **Stop active tasks & upgrade now** (`force_terminate: true`).
3. Verify:
   - The active Run terminates immediately and the upgrade proceeds to stage `b99999`.
   - When `b99999` fails Phase 3 health verification (or on real VRAM OOM on a tighter GPU), `localmodels` automatically rolls back to the previous healthy engine (`b12977`), leaving the model `loaded` and answering.
   - Web UI renders `[data-engine-upgrade-state="rolled_back"]` (e.g. `"Couldn't start b99999; reverted to b12977. The model started but didn't answer."` with **Retry**).
   - A fresh Room prompt succeeds on the restored engine without reloading weights.
   - Run `localmodels engine override clear llama.cpp` and verify override cleanup.

### B5 — Old engine cache pruning (`library prune`)

1. Run `localmodels library prune --dry-run --json` after completing an engine upgrade (optionally seeding a sentinel `.rollback` marker and an unreferenced dummy directory to confirm retention rules).
2. Verify `reclaimed_bytes > 0`, obsolete engine versions and archives (e.g. `b11370` and failed `b99999` stub) appear in `deleted`, while the active engine (`b12977`), its archives, any `.rollback` marker, and frontends actively referenced in state remain in `kept`. Run without `--dry-run` only when reclaiming scratch space after capturing evidence.

## Evidence

Retain per suite in the run's evidence directory:

- Redacted `GET .../kit-update`, `GET .../local-models`, and `linger-computer-daemon localmodels update --status --json` responses before/after every transition.
- Daemon PID and inference engine PID before/after kit hot-swap (Suite A2).
- Model weight inode/size/mtime table, loopback port, API key hash (never raw key), and `tokens_per_second` before/after engine upgrade (Suite B2).
- File mode/ACL listings for `active.json`, `bundled.json`, `rejected.json`, `engine-overrides.json`, and `config.json`.
- Screenshots of: Details `Local models engine` (`Bundled` and `Updated`), kit `available`/`downloading`/`rolled_back` banners, 2-step rollback confirmation, engine upgrade available strip (download size vs cached `Restart to update`), `UpgradeEngineDialog` busy modal, `waiting_for_idle`/`staging`/`restarting` strips, `rolled_back` recovery strip, and post-upgrade Room replies.
- Redacted `computer-daemon.log` excerpts covering `localmodels.kit_*` and `localmodels.engine_upgrade_*` events (confirming zero leaked tokens or unredacted secrets).
