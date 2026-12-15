# Local installation core

This package owns instance state, the Native service lifecycle, local account
provisioning and Computer enrollment. The installer service
(`apps/linger-installer`) adapts its structured inputs and redacted events;
the core must not import app source or depend on browser/terminal UI.

Keep instance mutations locked and private state owner-only. Never infer real
Room execution from readiness. Do not reset existing accounts or Computer IDs,
stop unrelated processes, pull mutable images, or delete volumes as recovery.
Every installation runs natively from a Linger source checkout; Docker is not
used.

On Windows `windowsPrivatePath` makes a private target strictly owner-only with
a protected DACL (`owner + SYSTEM` FullControl), rejecting UNC paths, reparse
points/links on the target or any existing ancestor directory
(`UNSAFE_PARENT_LINK`), foreign target ownership (accepting
`BUILTIN\Administrators` when the current user is an administrator via active
or UAC-linked token), inherited access, and shared access on the target itself.
Ancestor directories are checked only for links/reparse points and container
type, not ancestor ownership or ACLs, so nested folders on Windows data drives
such as `D:\program\Linger` are accepted. The Daemon's `privatefs` follows the
same policy while holding ancestor directory handles open without
`FILE_SHARE_DELETE` during target open to prevent concurrent rename races.
`windowsPrivateLocation` runs the same check non-destructively without creating
folders or changing ACLs. When `linger-computer-daemon.exe` is available,
Windows private-path validation (`validate-private-path`) and process/listener
snapshots (`process-snapshot`) run through a persistent NDJSON
`linger-computer-daemon.exe platform --worker` process (stripping
`LINGER_NATIVE_PROCESS_LEASE` and automatically falling back to the persistent
PowerShell worker / `netstat.exe` when the daemon binary is absent or older).
The PowerShell fallback script checks
`$ExecutionContext.SessionState.LanguageMode` first, emits Win32 P/Invoke stubs
in memory via `Reflection.Emit` instead of compiling C# through `Add-Type`, and
reports the offending ancestor path or SID or sanitized exception/worker
diagnostics (never raw stderr prose). A refusal leaves the installer as its
code and reason (`windowsPrivateRefusal`, keeping legacy parent-owner/access
reason codes recognized for backward-compatible parsing), never as its words:
in the `startFailure` line on stdout when the installer manager cannot start,
in the `--user-keys` outcome, and in the `--inspect` failure outcome
(`inspectSetup` propagates the `WINDOWS_PRIVATE_PATH_UNSAFE` refusal instead of
wrapping it as `LOCALMODELS_SETUP_UNAVAILABLE`). Repair skips propagation when
the protected DACL already grants inheritable FullControl to the owner and
SYSTEM on a directory, or FullControl to both on a file. Private paths with
partial rights still receive the full repair. Rewriting a directory DACL
propagates to its existing children and can time out on a large cache tree.

Launch the fixed private-path scripts with PowerShell `-Command`. Encoding
the whole script lengthens the Windows command line and can stall startup.
Keep paths and operation parameters in the JSON sent over stdin only.

`atomicPrivate` closes and removes its temporary file on failed writes or
syncs as well as failed publication. A failed replacement keeps the previous
private file available, without leaving partial configuration copies behind.

The account file records provisioning history, not current database readiness
or a promise that its saved password is still current. While collaboration
services wait for HTTP readiness (strictly after every service spawn settles),
`preProvisionLocalAccount` creates or loads `local-account.json` and runs the
local owner command directly against PostgreSQL whenever `provisioned` is
`false` (never sending passwords over HTTP, never skipping origin verification,
and never marking `provisioned: true`), draining or aborting on readiness
failure before rollback stops services; `ensureLocalAccount` then runs under the
`account` stage, proves the origin, confirms login (hitting HTTP 200 on its
first request when pre-provisioning succeeded), and marks `provisioned: true`.
On HTTP 401, the existing idempotent owner command establishes whether this
email owns the deployment and can recreate a missing owner without resetting a
password. Confirm login after it: a provisioned owner whose password was
deliberately changed remains ready when the owner command succeeded and login
still returns 401. This grants no session and does not replace saved
credentials. A failed owner command, other login errors, or an unprovisioned
account whose login fails must not be treated as a changed password.

Each instance directory holds `user.env` (0600), the only file a person edits:
`COMPOSIO_API_KEY`, `SONIOX_API_KEY`, `XAI_API_KEY`, `OPENAI_LIVE_API_KEY` and `TZ`
(`user-environment.ts`). Every mode merges it into the generated
`compose.env` / `native.env` over a developer checkout's `.env` and under the
installer's own values; other names are ignored with a warning, and the file
is created from a template once; ordinary reads never rewrite it. The desktop source
package's `.env` is not read. The generated environment sets
`LINGER_LOCAL_SPEECH` (local speech transcription) from the installer's own
environment, else a developer checkout's `.env`, else `on`, so an installed
Linger enables local speech by default unless disabled with `off`. Voice keys are normally saved in the app
(TeamHub); a key in `user.env` overrides it. Whenever the distribution has
voice tools for this computer, Native prepares them and runs LiveKit with
the key pair and ports in the instance's `livekit.env`, with or without a
voice key; without them, or when they fail to prepare or LiveKit cannot
reserve a local port, services get `TEAMHUB_VOICE_MEDIA=off` and
`LINGER_LOCAL_SPEECH=off` and the install continues. On cold first installs (no provisioned account, no `SONIOX_API_KEY`
or either cloud Live key, and an unextracted, undamaged voice-tools archive) when an
explicit `launchVoiceToolsBackground` callback is supplied (such as
`createVoiceToolsBackgroundLauncher(installerScript)` from
`apps/linger-installer`), Native reserves LiveKit's loopback HTTP port before
launching the parallel `runtime` branch (reclaiming orphans once on `EADDRINUSE`
and disabling voice if still occupied), passes `TEAMHUB_VOICE_TOOLS_BIN` to
TeamHub only, spawns a detached `--prepare-voice-tools` worker strictly after
`reclaimEarlierProcesses`, and releases the reservation and commits `"go\n"`
only right before returning a kept-running outcome (aborting the worker on
cancellation or rollback); upgrades, existing accounts, configured voice keys,
and damaged caches keep voice preparation and LiveKit startup synchronous. `acquireNativeArtifact`
locks per artifact under `tools/native/components/.locks/<key>` with bounded
`INSTANCE_BUSY` retries so concurrent component preparations do not contend.
The services' `voice`
setting tracks only the tools, so a key change never restarts them through
it. A native process restarts when its generated environment changes.
The desktop passes the HTTP(S) proxy it resolved from the login shell or OS
system proxy as `LINGER_SYSTEM_HTTPS_PROXY` and any login-shell `NO_PROXY`
entries as `LINGER_SYSTEM_NO_PROXY` (`service-proxy.ts`). When the person set
no `HTTPS_PROXY` themselves and `LINGER_SYSTEM_HTTPS_PROXY` is a valid
`http://`/`https://` URL, Native gives TeamHub and node-services
`HTTPS_PROXY` with `LINGER_SYSTEM_NO_PROXY` and loopback merged into `NO_PROXY`
(under the existing `NO_PROXY`/`no_proxy` casing), and `runDaemonModelSource`
(`daemon-model-source.ts`) forwards the same `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
to `linger-computer-daemon model-source` commands so BYOK checks, model listing,
and setup apply honor OS proxies. TeamHub then sends every
https call to the outside through it (voice key checks and file
transcription, Composio, web search, connected-app file transfers), and the
node-services voice workers tunnel Soniox, xAI and OpenAI through it. Native records
the proxy (and any non-default `noProxy`) in their settings, so a changed or
removed proxy or bypass list restarts them on the next start; without a proxy
their settings are unchanged. The installer's own commands, LiveKit, the local
models and the web server never get it.

Adopting a legacy environment keeps nonempty values already set in `user.env`.
Adoption and saved key updates recognize plain, exported and whitespace-formatted
assignments through the same helper. Each changed key replaces its first assignment
in place and removes later duplicates, or is appended once when absent. This keeps
values beside their template comments without duplicate secret values. The legacy
file is removed only after the private atomic write completes.

Generated native values preserve quoted paths and literal backslashes by
checking their complete dotenv file with the launcher's parser. Multiline,
NUL-containing or otherwise unrepresentable values fail before publishing
the environment file.
Every port the installer chooses (`ports.ts`) must be free on both
127.0.0.1 and ::1 with nothing answering there: `localhost` resolves to ::1
first on macOS, and a program on ::1 alone would answer for a service that
bound 127.0.0.1 without an error. UDP allocation holds the bound IPv4 socket
while checking ::1 (and non-loopback local interfaces when `allInterfaces` is
set, as LiveKit's RTC UDP port requires on Windows where LiveKit binds and
advertises local interfaces alongside loopback with `use_ice_lite: true`
because Windows blocks cross-scope UDP between WebRTC's non-loopback sockets
and `127.0.0.1`, while ICE-Lite keeps LiveKit from auto-injecting public STUN
servers when `node_ip` is unset; single-port UDPMux snapshots local interfaces
at startup) instead
of closing and rebinding 127.0.0.1, and falls back
to unprivileged non-ephemeral ports when OS ephemeral UDP ports fail or
collide. The web static host listens on both.
Creating an instance also reserves other instances' saved LiveKit HTTP and RTC
ports, even while their voice services are stopped. Each
start re-checks a stopped service's ports and moves one another program took
to a free port, persisted in `instance.json` or `livekit.env`, so the service
restarts with the new environment. The web port is the product origin
(`instance.origin`, `WEB_PUBLIC_ORIGIN`). For the desktop's instance
(`externalComputer`) it moves like the others: the desktop follows the origin
the installer reports and keeps its Computer and session. A Computer this
installer enrolled keeps the origin once the owner account exists (or a
database set aside from an older install marks it to be made again), because
its self-update source and a pending enrollment credential name it; there it
moves only before that. A moved port is saved without the checkout an
update rebinds to, which `instance.json` names only once the services serve
from it. The account step sends a password only
after the origin's `/v0/local/identity` proof, and a service that stops on a
taken port names the port, instead of a foreign server's answer or a bare
failure.
Every update or recreate path stops node-services on its own, right before
TeamHub restarts (natively: for a changed configuration) and while TeamHub is
still up, so its graceful shutdown requeues in-flight Agent Runs.

`inspectSetup` keeps tool downloads and state in `home`; `targetHome`, when
provided, selects the installation paths to inspect independently of that cache.
Setup inspection, model pricing, and pre-enrollment download/load go through
the stateless Go CLI `linger-computer-daemon localmodels setup-inspect`,
`setup-check`, and `prepare` (`daemon-setup.ts`). `setup-inspect` runs one
`localmodels setup inspect --include-models` Python fork on kits that support
it and falls back to `setup inspect` plus `library status` plus `stack hardware`
on older kits. When no current daemon can run `setup-inspect` (none installed, or an older
binary that does not know the command), `inspectSetup` reports local models
unavailable and still returns the other runtime choices, so a standalone
installer page can open before the Computer release is built.
Those commands never create `operation.sqlite`. `prepare`
acquires Go's offline lifecycle lock and fences when a live Daemon owns the
state directory. Kit staging (`ensureLocalmodelsTool`) and OS folder reveal
stay in TypeScript.
During setup (`inspectSetup`), runtime preparation (`installNativeRuntime`,
`prepareRuntime`), and runtime sign-in checks (`inspectRuntime`), CLI Runtime
discovery, minimum-version verification, and authentication status are owned by
the Go `local-daemon` via `linger-computer-daemon probe-runtimes --json`
(`daemon-runtime-probe.ts`, locating the binary through explicit
`daemonExecutable`, `LINGER_COMPUTER_DAEMON`, or `PATH`), while `localmodels`
owns hardware/memory evaluation, local-model stack admission/lifecycle, and
managed harness installation and profile descriptors. When no daemon binary is
available, those entrypoints fall back cleanly to `localmodels` `harness`
status. When a runtime has no private Harness copy or profile under
`<home>/runtime/harness` (`tools/<runtime>`, `runtime/<runtime>`, or
`bin/<runtime>*` missing, as on fresh installs or when switching from another
managed runtime), Codex and Claude Code are checked by the daemon alone
(`inspectRuntimeWithDaemon`): `inspectRuntime` never starts the `localmodels`
kit for them, and `prepareRuntime` reuses a runtime the daemon finds ready or
awaiting sign-in instead of downloading a private copy. Only a runtime the
daemon cannot find still installs through `localmodels harness apply` for now;
BYOK passes `managedHarness: true` because it writes its model profile into
that private copy. Runtimes that already have a private Harness under
`<home>/runtime/harness` keep the `localmodels` plus daemon reconcile path. Byte
progress carries `subject` (`bundled` for files copied from the package,
`dependency`, `kit`, `harness` with `name`, `gateway`, `model`, `engine`) so
callers word only real downloads as downloads. `managedRuntimeEnvironment`
prefers `probeRuntimesWithDaemon` plus saved `model-source.json` profile
directories and falls back to `inspectSelectedRuntimeDescriptors` (`localmodels
harness status`) when the daemon probe is unavailable; `inspectRuntimeDescriptors`
and `readManagedModel` still read `localmodels` descriptors only and never probe
`local-daemon`. Cross-version updates pass `reuseInstalledIfCompatible: true`,
reusing an already-installed runtime via daemon probe when its version meets
the pinned `runtimeBaselines` (preserving saved profile directories and skipping
`harness plan/apply`) while resolving `managedRuntimeEnvironment` lazily only
when falling through to `harness plan/apply`. Local bundled `.tar.gz` native
dependencies and cold `localmodels` kit unpacks compute per-file SHA-256 hashes
in memory during streaming extraction, verifying archive checksums before stage
promotion and retaining warm on-disk integrity verification.

The home is `LINGER_HOME`, else `~/.simplexai` (`home.ts`). Installs from
before the product was renamed Linger convert once in
`legacy-migration.ts`, which the installer runs before it opens the home (except
inspection and stop modes) and
the desktop runs through `installer.js --migrate`. Under each instance's lock
it stops the instance's Computer and native services, renames `SIMPLEX_*`
keys in the generated env files, and gives the instance its
`linger-<name>-<hash>` project name. The legacy project name in
`instance.json` marks an instance as not yet converted, so it is written last
and a rerun after a crash converges. A damaged record is skipped. An
instance that fails keeps its legacy names and is returned with its reason;
it does not stop the others or the installer, and the next start tries it
again. `loadInstance` refuses such an instance with an error that says so.
Only something still running keeps an instance unconverted: work its
Computer reports, or a native service that will not stop. A stop that fails
because its program or runtime left with the earlier app (an unreadable
Computer status, a failed idle stop, a recorded PID now owned by another
program, an old gateway's tools) counts as stopped. A Docker-mode record
(`mode` "source" or "release") is never converted or counted as pending:
`loadInstance` refuses it, and its compose project name removes its
containers. The
cache markers `.simplex-files.json` and `.simplex-model-package.json` keep
their names.

Native PostgreSQL runs `initdb --no-sync` in `native/postgres-data.partial` and
moves it to `native/postgres-data` only once it succeeds, so a killed `initdb`
never leaves a directory that later attempts treat as initialized. A
`postgres-data` with `PG_VERSION` but no `postmaster.opts` (which only a started
server writes) never served a connection, holds no data, and is initialized
again. Skipping `initdb` fsync trades a narrow unrecoverable-cluster window on
OS crash or power loss before kernel writeback (if `postmaster.opts` survives
while base catalog files are torn) for faster cold setup; normal process
crashes or kills before `postgres` starts remain self-healing via `.partial`
and the `postmaster.opts` guard. On a freshly initialized cluster (`!initialized`), `prepareNativeDatabase`
starts `postgres` and runs a single `psql` readiness-and-create loop against
`postgres` (`CREATE DATABASE simplexai ... \gexec`, up to 60 s per attempt
bounded by the 120 s deadline, retrying only on `psql` exit code `2`,
`COMMAND_STDIN_UNAVAILABLE`, or `COMMAND_TIMEOUT`, failing immediately on other
exits or spawn errors with password redaction or if `postgres` stops), skipping
`pg_isready`, `createdb`, and `preLingerSchema`.
A running PostgreSQL whose configuration changed restarts like LiveKit and
TeamHub: a release that repins the PostgreSQL archive unpacks it into a new
component folder, so the server an earlier release left running differs in
its executable path and must not stop the install. On an already-initialized
cluster (`PG_VERSION` 17 with `postmaster.opts`), `prepareNativeDatabase` first
runs one combined `psql` probe against `simplexai` (`\gset` + `\if`) that
proves server readiness, database existence, and whether a pre-Linger schema is
present in a single subprocess, falling back transparently to the `pg_isready`
loop, database check/`createdb`, and `preLingerSchema` whenever the probe fails
or returns unexpected output. Cold startup readiness waits up
to 120 seconds (logging elapsed progress every 15 seconds) while `postgres`
stays alive so slow disks and Windows antivirus scanning do not time out during
initial data-directory fsync, while still failing immediately if `postgres`
exits.

On Windows `postgres.exe` refuses a token with Administrators enabled. When
the installer runs elevated (Run as administrator, the built-in
Administrator), its supervisor starts `postgres` through a fixed PowerShell
program (`windows-restricted-token.ts`) from a copy of its own token with
Administrators and Power Users disabled, as `pg_ctl` does; `initdb` already
does this itself. The wrapper creates `postgres` suspended, assigns it to an
anonymous non-inheritable Win32 Job Object configured with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (no breakaway) before resuming, and calls
`TerminateJobObject` in `finally`, so stopping the wrapper atomically cleans up
`postgres` and every forked backend grandchild without PPID-snapshot races.
`postgres` stays the supervisor's descendant, so its lease
tree, log and stop work as before. What an elevated process creates is owned
by Administrators; `windowsPrivatePath` accepts that owner as well as the
user when the user is an administrator (Administrators enabled in the token
or in the elevated token UAC links to it, as Git for Windows decides), since
an administrator can take ownership of any file. A standard user is refused.

On Windows the installer stages UTF-8 application manifests beside the bundled
PostgreSQL tools before recording their file hashes. This lets `initdb`
relaunch itself and start `postgres` when the profile path contains characters
outside the system code page. This copy uses the `<archive digest>-utf8`
component directory so older installers can still verify their own cache.
Both copies use the same instance data directory and the same executable path
in the supervisor's configuration hash. A matching live server keeps its
connections during the upgrade. Its next start uses the UTF-8 copy.

The desktop's bundled TeamHub binaries (`teamhub-binaries.ts`) and native
dependency caches (`native-dependencies.ts`) record `[size, mtimeMs, ctimeMs]`
stamps keyed by the manifest SHA-256 digest (`STAMP_SETTLE_MS = 2_000`) via
`verified-stamps.ts` in `<dir>.verified.json` (`prebuilt.verified.json` beside
`prebuilt`, and `<component>.verified.json` beside extracted component trees).
Warm restarts and resumes reuse the verified manifest without re-hashing every
file once every recorded stamp is at least 2 seconds past coarse filesystem
clock resolution and matches `[size, mtimeMs, ctimeMs]`; any missing stamp,
unsettled timestamp (`< 2s`), or size/`mtimeMs`/`ctimeMs` mismatch triggers full
SHA-256 verification against the manifest (and missing or damaged TeamHub
binaries are copied again from the bundle before falling back to Go
compilation). Native dependency `.simplex-files.json` manifests also preserve
`readdir` traversal key order so older installers comparing serialized manifests
directly still match.

Every Linger release creates TeamHub's schema from the 852 baseline
migration, which refuses a database that already holds one. A database from
the desktop app before the rename has `public.accounts` but no applied 852
row in `goose_db_version`, so it can never migrate (`legacy-database.ts`).
Once the database is up, Native checks for that; for such a database it
stops PostgreSQL, marks `local-account.json` as not provisioned (so private
login/enrollment reads refuse it until the account step confirms the owner in
the replacement database) and
moves `data/agent`, `data/artifacts`, `computer-enrollment.token` and, last,
`native/postgres-data` into `simplex-backup-<UTC time>` in the instance,
deleting nothing. The database moves last so that a run stopped partway
still finds it and finishes the move, into the same folder when nothing
there would be overwritten. It then opens a
fresh cluster and logs where the data went. The desktop finds the newest backup folder
after the job, enrolls its Computer again once (the old Computer ID is
unknown to the fresh database) and shows the folder on its ready screen.

The Computer config's `local_models` section names the verified localmodels
tool, its `LOCALMODELS_STATE` and model base directory for the Daemon's model
library (`localmodels-computer.ts`). A fresh login passes it as
`--localmodels-*` options; it is part of the managed-runtime fingerprint, so an
existing Computer is rebound once on its next connect. A distribution without
the tool writes none. External Computers (the Desktop's) get the same paths as
the `LINGER_LOCALMODELS_*` keys of the installer's instance runtime. Every `localmodels` invocation in both the installer and the Daemon isolates
`LOCALMODELS_STATE` (`<home>/runtime/localmodels/state`) and
`LOCALMODELS_TOOLS_DIR` (`<home>/runtime/localmodels/tools`), and strips
inherited `LOCALMODELS_STATE` / `LOCALMODELS_TOOLS_DIR` values.
A home whose Quick Install ran before per-home isolation (0.1.6 and earlier)
keeps its deployments in localmodels' default
`~/.local/share/localmodels/tools`, so it stays there: when the home has no
per-home `owned.json` and its `runtime/localmodels/plan.json` names a
deployment that the shared `owned.json` owns, every call gets that directory as
`LOCALMODELS_TOOLS_DIR`, and the choice is recorded once in
`<home>/runtime/localmodels/tools-dir` for the installer and the Daemon to
follow.

Setup sets the Computer's model source exclusively through
`linger-computer-daemon model-source apply` (`daemon-model-source.ts`,
`byok-source.ts`): BYOK directly on bundled Pi with zero Python and zero
Bifrost, a local model after `localmodels library` has downloaded/loaded it,
and a subscription after its Runtime installs, signed in or not.
`prepareFoundationServices` persists GPU sharing consent and clears stale
`model-services.json`, and `prepareModelGateway` / `stopModelGateway` retire
any legacy pre-direct-Pi `model-gateway/gateway.json` and `model-gateway.json`
in pure Node without spawning Python.
The model source is applied only on an explicit setup choice (`setupChoice`,
`byok`, or a plan approval), which also clears any stale post-stop resume list
(`<home>/runtime/localmodels/resume-models.json`); a restart or version upgrade
from the saved choice keeps the saved source (`local`, `subscription`, or
`byok`) without re-running subscription apply or switching away from `byok` /
`subscription`. The installer reads `model-source.json` (`readByokEnvironment`)
and delegates all writes (including `--<runtime>-path` and `--bundled-pi-path`
filtering) solely to the Go Daemon CLI (`linger-computer-daemon model-source
apply`), with zero TypeScript post-write. `prepareLocalModels`
(`local-models.ts`) plans from the library document returned by
`linger-computer-daemon localmodels setup-inspect` on explicit
setup/approval/replan (not cold resume), honoring an explicit setup
`localModel` selection when given, saving `linger.local-model-plan/v1` in
`<home>/runtime/localmodels/plan.json`, and requiring approval via
`LOCAL_MODELS_APPROVAL_REQUIRED`, then downloads and loads the approved model
through `linger-computer-daemon localmodels prepare --jsonl` without acquiring
`operation.sqlite`. A standalone checkout defers that prepare until the Computer
release has installed the daemon. Structured failures carry their `causeCode` in
`details.causeCode` (a `stack-error/v1` without one gives its `code`, and its
own `message` follows the known explanation of its cause instead of being
replaced by it). A `LOAD_NO_ROOM` or `MEMORY_INSUFFICIENT` library refusal on a
`gpu:<index>` pool, from a load or from a failed status row of a load it
joined, also passes its `free_bytes`/`need_bytes` on as `details.gpuMemory`,
which the installer publishes as the job's `errorGpuMemory`. A download that
stays `idle` with the note `NO_ROOM_TO_LOAD` (which names no pool or counts) is
loaded once more, so the outcome either succeeds or keeps that note as its
`causeCode` with the load refusal's counts; `localmodelsFailure` likewise reads `STACK_VRAM_INSUFFICIENT`
with its byte counts from `stack-error/v1` (`freeBytes`/`requiredBytes`, guard
or execution) and `stack-result/v1` (`free_bytes`/`required_bytes`, with or
without `event`). An unreadable saved plan returns
`LOCAL_MODELS_RECOVERY_REQUIRED` with `STACK_PLAN_INVALID`.
`localModelsEnvironment` derives `PI_CODING_AGENT_DIR` and
`LINGER_LOCAL_MODELS_REVISION` directly from `model-source.json` whenever its
mode is `local` (leaving bundled Pi discovery to the daemon rather than pinning
a volatile app-bundle `LINGER_PI_PATH`).
`stopLocalmodelsWithDaemon` (`daemon-localmodels.ts`) is the primary stop entry
point for Desktop quit and installer `--stop`: it verifies any installed pinned
kit first (`LOCALMODELS_KIT_VERIFICATION_FAILED` on tamper) and delegates to
`linger-computer-daemon localmodels stop`, which routes to the live Daemon's
owner-only `POST /localmodels/stop` or runs Go's offline `StopAllOffline` under
a lightweight file lock without acquiring `operation.sqlite` (falling back to
legacy `stopLocalmodels` only when no compatible daemon binary is available).
Cold and warm resumes (`native-source.ts`, `resume.ts`) do not run
TypeScript `prepareLocalModels` or local-model restoration on resume; the Go
Computer Daemon owns startup restore from `<home>/runtime/localmodels/resume-models.json`
and on-disk `loaded` records across every model source mode.
Model ID validation across `localmodels-tool.ts`, `local-models.ts`,
`setup-models.ts`, and Desktop setup commands shares
`@linger/service-kit/local-model-id` (aligned with Go `ValidModelID`).
On cold resume, a saved `local` source preserves local
mode and prepares its runtime instead of letting an older `setup-choice.json`
overwrite `model-source.json` back to `subscription`.
`linked-runtimes.json` (`setup-selection.ts`) lists the subscription runtimes
(`codex`, `claude`) a setup signed in beside its `codex` or `claude` choice; a
job that names a choice rewrites it (none leaves only the choice), and
`inspectRuntimeDescriptors` reports those that are installed after the chosen
one, so the Computer runs either while the choice stays the default. A new
instance's owner is `DEFAULT_OWNER_EMAIL` (`admin@gmail.com`, `account.ts`) with
a generated password unless the caller names others; `ensureLocalAccount` leaves
an existing `local-account.json` as it is, so an upgrade keeps its sign-in.
`writeLocalLoginPassword` replaces only the password there after TeamHub
accepted a change (same checks as a read, written beside the file and renamed
over it, owner-only), and `writeLocalLoginEmail` replaces only the normalized
email under the same owner-only invariants. If `ensureLocalAccount` hits 401
for a provisioned `local-account.json` and `provisionOwner` cannot confirm the
stale saved email (for example after an email change in Settings or another
browser), it confirms the owner through the verified `POST /v0/local/session`
endpoint, immediately logs that probe session out, and reconciles
`local-account.json` with `writeLocalLoginEmail` so startup, resume, and
upgrades keep working. A plan whose model names a quantization carries
`libraryModel` (`<id>:<quant>`, `LIBRARY_MODEL_ID`), which setup downloads on in
the background when the person leaves the local model's installation for another
source. `inspectSetup` also lists every model the kit's catalog offers there
(`listSetupModels`, `setup-models.ts`) as `models` with `totalMemoryBytes`, for
the setup page's model picker. The list comes from the same `setup-inspect`
document: library status gives each model, its download, memory and whether it
fits (or needs more memory, or can never fit), and stack hardware (estimates
for the model alone) gives the kit's quality score, the estimated decode speed
and its `smartest`/`fastest` picks. A score of 0 means unscored and is left out.
When the catalog marks one build as the first to present for this card's tier
(`best_for_tier`, an 8-16 GiB NVIDIA card's compact candidate), the listing
carries it as `bestForTier` and the setup page lists it first among the builds
that fit, while `recommended` stays the model the page offers to install.
A failing library report leaves the list empty (the page keeps the planned model
alone) and a failing hardware report leaves it without estimates; neither fails
the inspection. When `report.stack` reports a memory or plan-selection hold while
`payload.library` explicitly confirms a fitting model (`fits_now: true` or
`state: "loaded"`), `resolveSetupLocalModels` (in `setup-plan.ts`) promotes the
best fitting library model (`pickBestFittingSetupModel`) to `state: "ready"`
(`eligible: true`) to stay aligned with `prepareLocalModels` (which reuses the
same ranking in `buildPlanFromLibrary`); pre-`fits_now` kits that omit `fits_now`
are not promoted over a `stack` hold unless already `loaded`. When zero models
fit on capable hardware, it preserves `state: "blocked-now"` with the target
model name and memory counts. For unfitting hardware-capable rows,
`setupModelsFromDocuments` derives the live OS available RAM unlock threshold
(`ramUnlockBytes`) from `minimum_unlock_bytes` when present, else
`host.ram_available_bytes + max(0, load_need_bytes - load_free_bytes)` for
non-GPU rows, or `load_need_bytes` on discrete GPU rows only when
`load_free_bytes === host.ram_available_bytes` (never using VRAM
`minimum_memory_bytes` as host RAM), falling back to `reason.need_bytes` or
`minimum_memory_bytes` on older kits. When blocked solely on host RAM (no
`gpu-memory-required` reason), `resolveSetupLocalModels` filters candidates to
`needed > availableRam` before selecting the smallest capable model so a legacy
floor below `availableRam` cannot abort the rewrite, and includes discrete GPU
rows carrying a verified `ramUnlockBytes`. `checkSetupModel` prices one picked model by
calling `linger-computer-daemon localmodels setup-check`, which validates the id
with Go `ValidModelID` and prefers `localmodels library status --json`
(matching `prepareLocalModels`), falling back to offline `stack plan` when
an older kit does not support `library status` or omits `fits_now` on a
non-loaded candidate: whether it fits, else the kit's
refusal code (such as `MEMORY_INSUFFICIENT` or `DISK_INSUFFICIENT`),
`PLAN_FAILED` when it names none, `MODEL_UNKNOWN` for an invalid or missing id,
or `MODEL_SUBSTITUTED` in legacy `stack plan` fallback; and its memory, download
and disk needs. Setup downloads call
`linger-computer-daemon localmodels prepare --download-only` and do not acquire
`operation.sqlite`. Legacy BYOK migration still uses `withLocalModelsLock`;
`restoreByokSource` waits up to 180 s for it before
reporting `LOCAL_MODELS_BUSY`. `restoreByokSource` (`local-models.ts`) returns
immediately with zero subprocesses for direct-Pi BYOK state (`gateway_url: null,
runtime: "pi"`). Only legacy Bifrost or non-Pi BYOK state acquires the lock for
a one-time migration to direct Pi via the Daemon; any failure
(`LOCAL_MODELS_BUSY` when the lock never frees) is logged and returned as
`details.byokGateway`
(`{ code, message }`) of a successful resume, so Linger still opens; the
Computer reconciles the profile before the next Run (`EnsureGateway` in the
Daemon's `internal/localmodels`).

`runProcess` decodes stdout and stderr as separate UTF-8 streams before
capture and output callbacks, preserving characters split across pipe reads.
An output callback failure stops the owned command and rejects its promise
after the process closes; later output is not delivered to a failed callback.

Each native service runs under a detached supervisor
(`native-process-worker.mjs`) whose record holds its PID, birth and an
unguessable lease. On Linux, the supervisor and spawned installer Node
processes (`linuxNodeFdHygieneArgs` in `native-process-fds.ts`) close inherited
non-`O_CLOEXEC` descriptors and listening TCP or Unix sockets >= 3 (keeping the
active IPC channel) so detached services cannot hold parent Electron sockets
open after quit. POSIX finds the service's processes by process group and
the lease in their environment. Windows has neither: the lease is in the
supervisor's command line (its job file name) and the tree follows parent
links (`windowsLeaseTree`), which break when a parent dies first. So on
Windows a stop ends one snapshot of the tree leaves first and the supervisor
last; a supervisor with nothing under it counts as stopped (the PowerShell
of its own process listing does not count as its service); a program file
starts as `source-native.mjs`'s direct child, not through cmd.exe, so it ends
with its supervisor. Before the services start and after a stop, the
installer ends what an earlier run lost track of (`reclaimNativeOrphans`): a
supervisor whose job file is in this instance's process directory under a
lease no serving record holds, and a process on one of this instance's
ports whose command line runs from this installation's folders but belongs
to no recorded service, with its wrappers up to its supervisor. Never by a
program name alone, and never the installer or what started it. If the
recorded PID and creation time still exist but the command line is missing,
stop checks a fresh process listing: CIM can report that incomplete row once
for an exiting process. If the same process remains with an unreadable command
line (for example an elevated launch stopped from an unelevated process), stop
writes the lease-keyed `.stop` file and waits up to 6 seconds so a Windows
supervisor polling `.stop` can terminate its own child tree with its own token.
Inside `native-process-worker.mjs`, `.stop` polling tracks in-flight kills
separately from the observed stop latch (so retry attempts remain re-entrant if
a kill fails to clear the tree) and bounds post-exit stdio draining to 1 second
once stop is requested (preventing orphaned grandchild pipe holders from hanging
supervisor exit). If the process stays alive after the wait, stop removes
`.stop`, fails without signalling it, and keeps the record. A start cannot replace
it, and a PID reused by another process does not prevent discarding a stale
record. Readiness on Windows also needs each
port's listener inside that service's tree: an
earlier release's TeamHub or web still on the port would otherwise pass the
health check for a service that could not bind, and a port held by another
program fails the start after 15 seconds instead of at the deadline. The
listener lookup streams IPv4 TCP rows from the Windows system netstat in
parallel with the process listing; process-only inspections need no port lookup.
Every `windowsProcesses` call runs a fresh PowerShell CIM query so callers after
a concurrent spawn or kill never observe a pre-mutation snapshot. Multi-service
inspection (`inspectNativeProcesses`) and shutdown (`stopNativeProcesses`, which
single-service `stopNativeProcess` also delegates to on Windows) batch
explicitly across services on Windows: inspection skips PowerShell when no
records exist and otherwise reuses one snapshot; batch shutdown validates
identity in dependency order (giving each service its own retry on transient
empty-command-line CIM rows), writes `.stop` request files sequentially before
signalling, terminates children leaves-first in dependency order, never
terminates a supervisor-only tree until a post-`.stop` snapshot confirms no
child was spawned before `.stop` landed, uses bounded `process.kill(pid, 0)`
liveness waits for terminated children and fast-exiting supervisors, and at the
12-second deadline checks cancellation and refreshes each subsequent service's
snapshot immediately before invoking `taskkill /T /F`. Record-load failures,
Pass 1 identity-verification failures, and `.stop` write failures truncate
before signalling so downstream services stay untouched; once Pass 1 enters
leaves-first child termination across verified services in dependency order, a
later failure (such as a 12-second deadline timeout or record cleanup error on
an earlier service) surfaces at that earlier service while verified downstream
services may already have been terminated. Because Windows stops verified
services concurrently in one batch, `onServiceDone` durations (and the
per-service values in `Native stop timings (s)`) measure cumulative elapsed
time from the start of the batch rather than isolated per-service wall-clock
time.

On POSIX, a start that finds the recorded supervisor gone but processes
still carrying its lease (the app was killed with it) ends them as a stop
does and starts the service again. A live recorded PID or process group
without the lease proves nothing and is refused, never signalled; on Linux, a
stale PID whose `kill(pid, 0)` returns `EPERM` and whose `/proc/<pid>` UID
differs from the current user is treated as foreign and cleared without
signalling it, and `EPERM` while signalling a leased process revalidates the
lease before raising `NATIVE_PROCESS_SIGNAL_DENIED` with the service and PID.
During POSIX `stopLease`, draining descendants are polled by PID
(`posixLivePids`: `/bin/ps -p ... -o pid=,stat=` on macOS, `/proc/<pid>/stat`
on Linux, excluding zombies) with full `nativeLeaseProcesses` refreshes once
tracked PIDs exit or every 500 ms so newly spawned descendants are caught and
reused PIDs cannot stall shutdown; once descendants have drained, `stopLease`
gives the supervisor up to 500 ms (`POSIX_SUPERVISOR_SELF_EXIT_WAIT_MS`) to
flush its final output and exit on its own before escalating to `SIGKILL` (and,
when `SIGKILL` is needed, waits briefly for the supervisor PID to exit) before
running the post-supervisor lease and process-group confirmation, and skips any
extra scan once that loop settles cleanly.
On macOS every identity check reads `ps` start times in the C locale.
Linger 0.1.2 recorded them in the locale it ran in; such a record is
converted once to the C-locale birth when `ps` in the installer's own
locale still prints the recorded birth for the live leader holding the
lease, and is otherwise left as it is. A start
that fails before its record is kept ends what it launched: by the lease,
or, when the lease cannot be proved, by the group of the supervisor it has
not reaped yet, whose PID cannot belong to another program. A supervisor
gets 30 seconds to report ready, and such a rollback 15 seconds; on a heavily
loaded host one lease listing can outlast that, so the rollback fails only
when a fresh listing taken after a kill pass past the deadline still finds
the lease. Before the
services start, `reclaimNativeOrphans` also ends, on POSIX, a supervisor
whose command line names a job file in this instance's process directory
under a lease no record holds, once its environment proves that lease; an
attempt that failed or was killed before keeping a record would otherwise
leave PostgreSQL holding `postmaster.pid` against every retry.

The supervisor writes one `[linger-supervisor] <name>` line to the service's
log when it starts the service and for every exit (code, signal, uptime and
whether it restarts). A start with `restartOnExit` (all native services—
PostgreSQL, LiveKit, TeamHub, node-services and web—at `SERVICE_RESTART_POLICY`)
makes the supervisor itself start the service
again when it exits unasked, after 1, 2 and then 5 seconds, ending first what
the exited service left under the lease. The supervisor owns the service and
outlives the app, so this also covers a headless install and a closed window.
An exit within the first 10 seconds of the first run is a startup failure the
installer reports, never restarted; five exits within a minute end
supervision with a `gave up restarting` line, the supervisor exits, and the
next resume starts the service as one that is not running. Every intended
stop (`stopNativeProcess`, `stopNativeProcesses`, a configuration restart, quit,
uninstall, `reclaimNativeOrphans`) first writes `<name>.<lease>.stop` beside the
record; the supervisor reads it before deciding, polls it at 50 ms granularity
during restart backoff, and checks it again right before restarting, and on all
platforms skips its post-exit lease check to flush and exit immediately once
`.stop` is present (since `stopNativeProcess` owns stopping every leased
descendant on both POSIX and Windows), while the POSIX stop also kills what
holds the lease after the supervisor, so a restart racing the stop cannot
outlive it. A start without `restartOnExit` logs exits with
`reason=not_supervised`.

Native runtime and localmodels kit verification (`native-runtime.ts` and
`localmodels-tool.ts`) stop assigning files on the first mismatch and wait
for every active verification worker to finish before reporting failure.
Recovery moves or removes an invalid runtime or kit only after those
workers have released their file handles.
When bundled Native services (`native-runtime.ts`) or bundled TeamHub binaries
(`teamhub-binaries.ts`) fail verification, the installer logs the first
failure and includes it in the fail-fast error for releases that cannot build
or compile from source. File mismatches name the manifest entry and show the
expected and actual size or SHA-256 when compared.

Every download offered by both a global host and a mainland-China mirror
goes through `downloadInRegion` (`region.ts`), which tries the home's
download region first and never drops a source; the region is
`SIMPLEX_REGION`, else Linger's private `<home>/installer/region.json`
(`linger.installer-region/v1`, also accepting `simplex.region/v1` on read; a
user choice does not expire, a probe lasts 6 hours and a fallback 1 hour;
legacy `<home>/runtime/region.json` is consulted only for `method: "user"` until
auto-convergence clears it), else a
best-of-three npm registry probe (up to 1 MiB per round, fastest wins; a
full-window first round short-circuits only on a 4x margin, when the other
registry delivered nothing, or on a 2x margin at >= 160 KiB/s, so slow
cold-start handshakes still run confirmation rounds). When
the preferred region fails to connect or transfers slowly while a mirror in the other
region proves faster, the transfer resumes there and rewrites `<home>/installer/region.json`;
an HTTP 404 does not. A `method: "user"` record is not overwritten;
`downloadVerified` keeps `minRemainingMs` while another mirror remains so a
faster alternate mirror finishing soon completes instead of aborting, and
keeps slow-mirror comparison enabled until a round measures host throughput.
`resolveRegion` tracks per-home resolution metadata (`method`, duration `ms`,
and probe rates) via optional `onResolved`, `cachedRegion` returns a forced,
settled in-process, or fresh on-disk region without probing npm registries, and
`downloadInRegion` / `downloadVerified` emit hostname-only diagnostic events
(`region_resolved`, `slow_switch`, `host_switch`, `region_fallback`) for caller
logs. The probe is shared per home, but cancellation belongs to each caller: one
setup leaving does not cancel another, and the last waiter leaving aborts the
probe so a later caller can retry. Even a cached region respects caller
cancellation. On cold offline installs where `cachedRegion` returns `undefined`,
`installNativeSource` kicks off `resolveRegion` in the background (aborted on
install completion or rollback) without blocking `release`, database prep, or
migrations, then finalizes `SIMPLEX_REGION` for native services right before
spawning them (adopting the background probe or a fresh `installer/region.json`
if ready, else `"global"` without waiting). Every `localmodels` child receives
only `SIMPLEX_REGION` (`cn` or `global` for an explicit env or `method: "user"`,
otherwise `"auto"`); inherited `SIMPLEX_REGION_FILE` values are always stripped
and never set so `localmodels` exclusively owns `$LOCALMODELS_STATE/region.json`
and offline `localmodels` commands never block on an npm probe. Across the
`linger <-> localmodels` seam, enforce 2×2 version-skew compatibility
(`Old Linger + New kit` and `New Linger + Old kit`): never share a multi-writer
file with `localmodels`, keep cross-process schemas additive-only, ignore
unknown extra fields on read, and degrade cleanly when optional fields or newer
schemas appear. The contract is in `scripts/installs/README.md`.

Verified downloads stop reading on explicit cancellation even when a response
body ignores the fetch signal. They retain the caller's abort reason, cancel
the reader and keep only resumable partial bytes; cancellation never waits
for the idle timeout or moves on to another mirror.
Rebuilding the checksum of a saved resumable partial also uses the caller's
signal, so cancellation stops local reads before another request starts and
leaves the partial file intact for the next attempt.
If that saved file already matches the trusted checksum, publish it without
another network request; the usual cancellation and atomic-rename checks still apply.

Move a freshly downloaded or unpacked file or folder into place with
`renameRetrying` from `fs-retry.ts`: on Windows antivirus and indexing hold
new files for a moment, and a plain rename then fails with EPERM.
Cancellation is checked before every rename attempt, including after a
retry wait, so a cancelled installation cannot publish the waiting file.

On Linux, bundled and downloaded kits are owner-writable: `0700` for
folders and executables, `0600` for other files. Setup and quit reopen sealed
kit versions under the publication lock without removing older interpreters.
An inaccessible retained kit does not block setup or quit; if setup holds the
lock, quit verifies the pinned kit without changing its permissions or stamps.
Keep source mtimes in sync with shipped CPython
timestamp caches: isolated Python children ignore `PYTHONDONTWRITEBYTECODE`
and would otherwise replace verified bytecode. macOS kits remain read-only.

Verified Windows kit files carry the read-only attribute before publication or
reuse so Python children cannot replace their checked bytecode. The separate
model data and tool state remain writable. Setup can replace a damaged kit
from its pinned archive; quit and uninstall do not download or execute a kit
that fails verification.

Setting `LINGER_LOCALMODELS_DEV_PYTHON` and `LINGER_LOCALMODELS_DEV_MODULE_DIR`
to absolute paths runs a local `localmodels` checkout instead of fetching the
published kit, and `LOCALMODELS_DEBUG` (`simulate` or `tiny`, or
`~/.config/localmodels/debug.json`) passes straight through to `localmodels`.

`installNativeSource` records wall-clock stage seconds (`timings`) in the job's
`details` and logs `Native install timings (s): ...` in the installer event log
without adding contract fields. Each wall-clock second counts toward exactly one
stage on the critical path, so stage durations sum to the total job duration:
`runtime` runs alongside `release`, `images`, and (on overlapped installs)
`migrate`, `services`, and `account`, and counts only the wait beyond that
parallel work, appearing only when the runtime or local-stack branch finishes
last. LiveKit binds its saved port before `prepareFoundationServices` (before
the fork on both paths), because the model controller asks the OS for a free
port. On fresh installs (`!switchingCheckout`, no provisioned account unless a
legacy backup was set aside, and no running services) and cold resumes
(`resume: true`, `!switchingCheckout`, and no running services), `migrate`,
`services`, and `account` run concurrently with `runtime`,
`prepareFoundationServices`, and `prepareModelGateway`, holding
`services`/`account` `succeeded` events and `saveSourceBinding` until both
branches succeed and aborting and draining both before rollback on failure; on
upgrades and live re-runs (`!overlapWithRuntime`), blocking `runtime` checks,
`migrate`, and `bindLiveKit` run sequentially first, after which
`prepareFoundationServices` and `prepareModelGateway` run concurrently with
`startAndAwaitServices` and `provisionAccount` under the same
`Promise.allSettled`, abort, and deferred `saveSourceBinding` barrier. On both
paths, degraded-tolerant runtime recovery (`restoreByokSource`,
`restoreSavedLocalModel`, and resume `prepareLocalModels`) starts eagerly in
the background as soon as the blocking runtime check finishes (overlapping
`release`, `migrate`, and `services` without blocking `migrate` on
`!overlapWithRuntime`), is awaited before `prepareLocalStackServices`, and is
aborted and drained alongside `runtime` before rollback on failure. When
`resume: true`, `prepareRuntime` inspects the selected runtime (or a saved BYOK
source's runtime) once and skips
`harness plan` and `harness apply` when it is already installed (falling back to
a full install if missing or unreadable), and passes the inspected descriptor
through `onRuntimeDescriptors` so callers avoid a second status probe. For BYOK with `pi`, `prepareByokNativeRuntime` enables
`skipHarnessWhenBundledPiMatches` so `installNativeRuntime` binds the verified
bundled Pi directly via its stable symlink (`ensureStableBundledPi` +
`--version` check) whenever `findHigherPrecedencePi` finds no higher-precedence
`pi` (`SIMPLEX_PI_PATH`, non-bundled `LINGER_PI_PATH`, or a strictly newer
harness copy; user `PATH` installs are ignored), falling back to `harness plan`
and `apply` otherwise. Within `release`, binary and native-runtime bundle checks run in
parallel, and per-artifact locks under `tools/native/components/.locks/<key>`
allow independent native tools to prepare without blocking each other;
collaboration services (`teamhub`, `node-services`, and `web`) always start
concurrently via `Promise.allSettled`, and when TeamHub's configuration changes
with `node-services` running, a running `web` whose configuration also changed
pre-stops concurrently alongside `node-services` (keeping pre-stopped
`node-services` and `web`, as well as pre-existing `teamhub`, untracked by
`started` so rollback does not stop previously running services). `runLocalmodels`
reads the kit's JSON event lines from stdout and stderr alike and forwards
byte progress (`total: null` without a total) and the download
`connecting`, `switching` and `retrying` stages of every command, labeled per
command; a host is shown only when it is a plain hostname, and unknown states
are ignored. `harness apply` also forwards its extract, verify and install
stages. Setup's `applySource` (`prepareByokRuntime`, `applyNativeSource`) uses
`idleTimeoutMs` (240 s) so streaming progress is never cut off by a fixed wall
clock, while legacy BYOK migration keeps its 90 s wall clock.
`prepareByokRuntime` logs elapsed time every 10 s while configuring the BYOK
profile and logs separate `runtime` and `profile` elapsed seconds when done.
`localmodels-active.ts` verifies signed `localmodels` Schema v2 manifests
against the pinned Ed25519 `keyId` registry and resolves
`<home>/tools/localmodels/active.json` (`linger.localmodels-active/v1`)
fail-closed against the Shell's bundled `LocalmodelsToolSource` (activating
verified kits newer than bundled, retiring overtaken or incompatible records
when `retireStale` is enabled, and enforcing channel gating and
`LINGER_APP_VERSION` compatibility). `ensureLocalmodelsTool`,
`installedPinnedTool`, `localmodelsComputerTool`, and `managed-runtimes.ts`
reconcile through `resolveEffectiveToolSource`. Passing
`installIfMissing: false` to `localmodelsComputerTool` returns an
already-installed verified kit via `installedPinnedTool` without downloading
(treating an unverified kit as absent); installer `instanceRuntime` uses that
non-blocking probe first and only downloads synchronously when the active mode
is `local` (or legacy `setupChoice === "local-models"` with no `model-source.json`),
leaving BYOK and subscription Desktop installs to warm-stage the kit in the
background after Ready. `prepareLocalmodelsTool` supports both self-contained `npm-package-v1` kits
(`tool.json` schemaVersion 1) and dual-layer `npm-package-v2` thin kits
(`tool.json` schemaVersion 2 + content-addressed shared Python runtime under
`<home>/tools/localmodels/python/<sha256>` verified via `runtime.json`), checks
for an optional sibling `bundled-localmodels-kit.tgz` (and
`bundled-localmodels-runtime.tgz` for v2) beside `distribution.json`
(via `bundledToolArchivePath` / `bundledRuntimeArchivePath` /
`LINGER_LOCALMODELS_TOOL_ARCHIVE`) only when
preparing `origin === "bundled"` (never for independently upgraded `active`
kits); if present, it fails closed on symlinks, non-regular files, byte size
mismatch, or SHA-256 mismatch and unpacks and verifies it through the same
`tool.json` / `runtime.json` manifest path without deleting the bundled archive. It waits for
and reuses an in-progress cross-process kit
download when the publication lock reports `INSTANCE_BUSY` (bounded by
`lockWaitMs` and cancellable via `signal`), logs region/mirror events and kit
preparation timings (`download`, `unpack`, `verify`); `runLocalmodels` logs sub-phase
breakdowns (`download`, retries/switches, `extract`, `verify`, `install`,
`post-download`) alongside its `tool checked in / ran in` line; `waitHealthy`
logs per-service readiness times and a summary across `web`, `teamhub`,
`node-services`, and `document-runtime`; `stopNativeSource` and
`stopLocalmodels` log per-step stop durations and `Native stop timings (s)` (on
Windows, native service entries report cumulative elapsed time from the start
of the batched stop rather than isolated per-service wall-clock time).

Run `pnpm --filter @linger/local-installation check` (`make check-packages`
runs it too); `make check-installer` runs its consumer, the installer, and
applies to changes that affect its public behavior.

## V2 Modular Releases

- `release-descriptor.ts` validates V2 release descriptors
  (`releases/<appVersion>/release.json`), pointers (`state/{current,pending,previous}.json`),
  and `state/denylist.json`, enforces `isSafeRelativePath` / `resolveSafeHomePath`,
  and persists JSON via `atomicPrivate` (which uses `renameRetrying`).
- `v2-esm-resolve.mjs` and `resolveBundleRuntimeEnv` (`native-runtime.ts`) wire
  decoupled `store/backend/<id>/node-services` bundles to shared
  `infra/node-deps/<shortId>/node_modules` via `NODE_PATH`,
  `LINGER_NODE_DEPS_DIR`, and `NODE_OPTIONS=--import=<fileURL>` so workers and
  child processes resolve ESM and CJS dependencies without junctions/symlinks.
- `native-source.ts` exposes `switchNativeRelease`, `restoreBaselineNativeRelease`,
  `stopNativeReleaseServices`, and `startNativeDatabaseOnly` under
  `withInstanceLock` with a bounded 30 s default `INSTANCE_BUSY` retry window
  (matching `runNativeSource`, so reopen/recovery waits cleanly for a detached
  quit `--stop` or exiting reconcile). Release switching and service stops leave PostgreSQL and
  LiveKit running, while `startNativeDatabaseOnly` starts only PostgreSQL for
  post-reboot V2 pre-commit database recovery. Requested service artifacts are
  validated before stopping running processes; `HOST: "127.0.0.1,::1"` is pinned
  after inherited environment variables, `TEAMHUB_LOCAL_IDENTITY_KEY` is
  redacted, and `TEAMHUB_WRITE_FENCE_FILE` points to
  `<home>/state/upgrade-write-fence`.
- `extractArchiveFallback` (`archive.ts`) validates tar entry paths and rejects
  symlink/hardlink targets escaping the extraction root.

## Local acceptance

Unit tests mock every process, so a change to install ordering, concurrency,
rollback, resume, or checkout switching also gets one real run on a
developer machine. Never touch the machine's own install (`~/.simplexai`,
`~/Library/Application Support/Linger`) or stop processes the run did not
start.

- Isolate everything a run writes. `LINGER_HOME` alone is not enough: the
  localmodels kit defaults to `~/.local/share/localmodels` and Pi to the one
  on `PATH`, so also set `HOME` to a scratch directory and
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, plus `LINGER_DESKTOP_USER_DATA` and
  `LINGER_BRIDGE_STATE_DIR` (otherwise the desktop removes the real bridge
  state). Use real paths: on macOS `/tmp` is a symlink and localmodels
  refuses it (`Unsafe runtime root`), so use `/private/tmp/...`.
- Run the desktop from source with `LINGER_CHECKOUT` naming the checkout under
  test (`apps/desktop/AGENTS.md`); add `--remote-debugging-port` to Electron to
  drive `app://setup/` over CDP. From source there are no bundled TeamHub
  binaries, so the installer prepares Go and compiles TeamHub, and its
  timings are not comparable with a packaged build.
- `LOCALMODELS_DEBUG=simulate:vram_gb=24` simulates the hardware, but a
  simulated local model echoes the prompt and fails `stack apply`'s answer
  check. Exercise a full install through BYOK instead, against the kit's
  stub endpoint once the installer has unpacked the kit:
  `PYTHONPATH=$K/modules $K/python/bin/python3.12 -P -s -m localmodels.debug_stub_server --bind 127.0.0.1 --port 18950 --model stub-model`
  with `K=$LINGER_HOME/tools/localmodels/<kit hash>`, then enter
  `http://127.0.0.1:18950/v1` and any key in setup. `--stop` leaves the
  simulated stub servers running; stop them yourself.
- Scenarios: a fresh install (runtime overlaps services and account in the
  job's stage timings); `--stop` then `--resume` on the same checkout (logs
  `Reusing the installed <runtime> runtime.` and overlaps); `--resume` while
  services run (returns `Services are already running.` with unchanged
  process IDs); and `--resume --source-repo` on another checkout (full
  `harness plan`/`apply`, migrations only after runtime preparation).
