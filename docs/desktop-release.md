# Desktop Release

Linger desktop releases are published in the public
[simplexai-labs/linger](https://github.com/simplexai-labs/linger) repository:
pushing a `desktop-v<version>` tag there runs GitHub Actions
([`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml)),
which builds the packages for macOS (Apple silicon and Intel), Linux x64 and Windows x64 and
publishes them as the GitHub Release of that tag. The workflow calls
[`scripts/ci/desktop-release.sh`](../scripts/ci/desktop-release.sh), so the
same steps also run on a developer machine.

This is the only release path.

## Downloads

The newest stable packages are always at
<https://github.com/simplexai-labs/linger/releases/latest>; a prerelease never
becomes the latest release. Link there, not to a version.

For the mobile companion app (Beta), desktop release notes should always reuse
these permanent rolling links rather than per-release mobile tags:

- iOS (TestFlight): <https://testflight.apple.com/join/vgz851MA>
- Android (APK): <https://github.com/simplexai-labs/linger/releases/download/mobile-latest/Linger-android-latest.apk>
  ([SHA256SUMS.txt](https://github.com/simplexai-labs/linger/releases/download/mobile-latest/SHA256SUMS.txt))

## Releasing

Before cutting any release, run the deterministic release-mode and version
checker from the repository root (see
[`.agents/skills/linger-release/SKILL.md`](../.agents/skills/linger-release/SKILL.md)):

```sh
node .agents/skills/linger-release/scripts/check-release-plan.mjs
```

It classifies changes since the previous release into a shell-upgrade release
(bumping `compat.minShellVersion`) or a `2+1` incremental-compatible release
(inheriting `compat.minShellVersion`), computes which bundles rebuild, checks
for `min_shell_version` gaps or irreversible SQL migrations, and picks the next
conflict-free unified `desktop-vX.Y.Z` version.

### Versioning policy (patch-first global monotonicity)

Every public stable Linger release ships as **one unified `Latest` GitHub
Release** (`desktop-vX.Y.Z`) containing both fresh 3-platform full installers
and changed `2+1` incremental App Bundles (`app-manifest.json(.sig)` +
`*.tar.zst`). Standalone `app-v* [Pre-release]` releases are restricted to
prerelease channels (`beta` / `canary`).

Until the team explicitly cuts a milestone minor bump, every stable release
(`desktop-vX.Y.Z`) increments the **patch** digit (`Z`) in a single globally
monotonic sequence:

- **Never reuse any previously shipped `X.Y.Z`** (including historical
  `app-v*` tags). Reusing a version fails `scripts/ci/changelog.mjs` validation
  (duplicate version entry) and breaks client
  `compareVersions(target, current) <= 0` update checks.
- **Automatic `min_shell_version` with manual override**:
  [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml)
  automatically bumps `compat.minShellVersion` to `<X.Y.Z>` when shell files
  changed since the previous `minShellVersion`, and inherits the previous
  `minShellVersion` otherwise so compatible installed clients take lightweight
  `2+1` hot-updates instead of downloading full installers. Dispatch
  `desktop-release.yml` manually with `min_shell_version=A.B.C` and
  `publish=true` if you need to override it.
- **Legacy `0.2.4` cutover switch (`--sync-channel-stable`)**: During the 1-2
  transition releases after switching `stable` clients to
  `releases/latest/download/app-manifest.json`, pass `--sync-channel-stable` to
  `scripts/ci/desktop-release.sh publish desktop-vX.Y.Z` so the temporary
  `channel-stable` pointer is refreshed after the draft release goes live.
- **Never tag or publish QA builds**: Private test packages must use
  `workflow_dispatch` on `desktop-release.yml` with `publish=false` (artifacts
  only; no Git tag, no GitHub Release, and no `2+1` bundle publish).

Stable releases use a two-stage Draft → Publish flow so release subscribers and
auto-updating clients never see placeholder notes before the final release notes
are attached.

In a checkout of simplexai-labs/linger:

```sh
# 1. Tag and push to build all targets and create the draft GitHub Release
git tag desktop-v0.16.36
git push origin desktop-v0.16.36

# 2. Once Desktop release finishes, attach release notes and publish as latest
scripts/ci/desktop-release.sh publish desktop-v0.16.36 --notes-file notes.md
```

- The tag is `desktop-v<major>.<minor>.<patch>`, optionally with a suffix such
  as `-rc.1`, beside the `cli-v<version>` tags of the CLI. A version with a
  hyphen is published immediately as a GitHub prerelease whose notes start with
  **Prerelease**; a stable version is created as a draft release until
  `scripts/ci/desktop-release.sh publish` validates the uploaded assets,
  attaches the release notes, marks it as the latest release, and cleans up
  matching `desktop-v<version>-rc.*` prereleases and tags.
- While the desktop app is in Beta, GitHub Releases carry `(Beta)` in the title
  (`Linger Desktop <version> (Beta)`) and `notes.md` should open with a short
  Beta notice to set expectations for new users. Keep stable releases
  non-prerelease so `releases/latest` and auto-updates continue to work.
- Before publishing a stable release, upgrade the previous stable release to
  the candidate on each platform following the
  [upgrade recipe](../.agents/skills/verify-linger/features/desktop-and-installer.md#upgrade-from-the-previous-release);
  a fresh install does not catch state an earlier release left behind.
- The version comes from the tag. The build writes it into
  `apps/desktop/package.json` for packaging and restores the file afterwards, so
  no version commit is needed.
- The release appears under the repository's Releases with the files listed in
  [Release Files](#release-files).

## How the workflow runs

The workflow runs for `desktop-v*` tags and from Actions → Desktop release →
Run workflow. `prepare` validates the version, `min_shell_version`,
`rollout_percent`, changelog entry (`docs/changelog/releases.json`), and
signing/update secrets before fan-out. When `publish=true`, `plan-bundles` and
three parallel `2+1` bundle jobs (`build-bundle-web`,
`build-bundle-node-native-deps`, `build-bundle-backend`, sharing
[`.github/actions/app-bundle-build`](../.github/actions/app-bundle-build/action.yml)
with `app-release.yml`) run alongside the installer builds (`build` for
`darwin-arm64`, `darwin-x64`, `linux-x64`, and `build-win32` for `win32-x64`),
which run on `ubuntu-24.04` (the macOS and Windows runners have no Docker), pull
the prebuilt `dmgtool` and `wintool` images from GHCR (published by
[`.github/workflows/desktop-packaging-images.yml`](../.github/workflows/desktop-packaging-images.yml)
whenever a packaging Dockerfile changes, with automatic fallback to local
`docker build`), notarize and staple `Linger.app` (`Contents/CodeResources`)
before building the DMG and then sign, notarize, and staple the DMG in a second
Apple submission (overlapping `.app.tar.gz` creation with DMG packaging so both
the DMG and the nested app work offline without CloudKit lookup), record
per-target SHA-256 handoff files (`macos-arm64.sha256`, `linux-x64.sha256`, and
`windows-setup.sha256`), and upload each release file once as an uncompressed
workflow artifact for 14 days (under its exact filename, such as the `.dmg`,
the `-setup.exe`, or the Linux `.tar.gz`), so testers download the installer
directly and the smoke jobs and `release` consume the same artifact without
duplicate uploads.

Before `release` publishes anything, three deterministic, credential-free
packaged smoke jobs verify every target (and also run on `publish=false` manual
runs):

- **`macos-smoke` (`macos-15`, needs `prepare` and `build`)**: downloads
  `Linger-<version>-macos-arm64.app.tar.gz`,
  `Linger-<version>-macos-arm64.dmg`, and `macos-arm64.sha256`; checks both
  digests with `shasum -a 256 -c`; and unpacks `Linger.app` and runs
  [`scripts/ci/posix-desktop-smoke.mjs`](../scripts/ci/posix-desktop-smoke.mjs)
  with the packaged Node.js runtime to verify the packaged layout and binary
  execute bits, macOS code signatures (`codesign --verify --strict` on
  `Linger.app`, `linger-computer-daemon`, `LingerWindowShare.app`, bundled
  `node`, and `CuaDriver.app`, plus `Contents/CodeResources`,
  `xcrun stapler validate` on both `Linger.app` and the `.dmg`, and
  `spctl --assess` on official `simplexai-labs/linger` publishes), live
  packaged installer security (loopback-only origin and `lsof` TCP listener
  audit, unauthenticated `GET /api/instances` returning `401`, cross-origin
  `POST /api/session` refusal, one-use bootstrap token replay returning `401`),
  bundled Pi reuse without a fresh harness download, and the real Pi RPC
  handshake (`get_state`, `get_commands`, and registered `mcp` extension
  command).
- **`linux-smoke` (`ubuntu-24.04`, needs `prepare` and `build`)**: downloads
  `Linger-<version>-linux-x64.tar.gz` and `linux-x64.sha256`; verifies the
  digest with `sha256sum -c`; and unpacks the archive and runs
  [`scripts/ci/posix-desktop-smoke.mjs`](../scripts/ci/posix-desktop-smoke.mjs)
  under the packaged Node.js runtime to verify the packaged layout and binary
  execute bits, live packaged installer security and `ss` loopback-only TCP
  listener audit, bundled Pi reuse, and the real Pi RPC and managed MCP
  extension handshake.
- **`windows-smoke` (`windows-2022`, needs `prepare` and `build-win32`)**:
  starts as soon as `win32-x64` finishes without waiting for `darwin-arm64`;
  downloads `Linger-<version>-windows-x64-setup.exe` and
  `windows-setup.sha256`, verifies the Setup against `windows-setup.sha256`,
  and installs those bytes silently under a fresh standard user. It checks
  bundled PowerShell 7.6.10, live packaged installer security (loopback-only
  origin and `netstat.exe -ano` TCP listener audit, unauthenticated `401`,
  cross-origin refusal, and bootstrap token replay `401`), bundled Pi reuse,
  and the real Pi RPC handshake (`get_state`, `get_commands`, and the
  registered `mcp` command from the bundled managed MCP extension) with no
  `NODE_PATH` override.

None of the smoke jobs starts full Linger services, uses model credentials,
downloads model weights, or verifies the graphical installer, model inference,
restart persistence, or uninstallation. `release` requires `macos-smoke`,
`linux-smoke`, `windows-smoke`, `plan-bundles`, and every scheduled `2+1`
bundle build to pass, downloads every `Linger-<version>-*` artifact plus
`macos-arm64.sha256`, `linux-x64.sha256`, and `windows-setup.sha256`, verifies
all three handoff digest files with `sha256sum -c` before removing them, signs
both the legacy Schema 2 `manifest.json` and the unified Schema 3
`app-manifest.json` (with embedded `shell.packages` and changed `2+1`
`.tar.zst` bundles; skipped cleanly on forks without `DESKTOP_UPDATE_KEY_PEM`),
writes `SHA256SUMS.txt`, and creates ONE unified GitHub Release (as a draft for
stable tags or published prerelease for hyphenated tags; reruns upload files to
an existing release with `--clobber`). A manual run creates a release only with
`publish` set, and a `publish=false` run skips `2+1` bundle jobs while still
executing all three smoke jobs.

The release goes to `RELEASE_REPO`, `simplexai-labs/linger` by default:

- **In simplexai-labs/linger itself**, the workflow's `GITHUB_TOKEN`
  publishes; no extra secret is needed. The tag is the one pushed, at the
  built commit.
- **In another repository**, such as a private copy, it publishes
  across repositories with the `LINGER_RELEASE_TOKEN` secret; `prepare` stops
  at once when that secret is missing. A tag points at a commit of its own
  repository, so the release creates `desktop-v<version>` in
  simplexai-labs/linger at that repository's default branch, and its notes
  name only the version.

simplexai-labs/linger is public, and so are its workflow logs and release
notes. The bundled archives come from the assets of the
[`native-deps`](https://github.com/simplexai-labs/linger/releases/tag/native-deps)
prerelease, which is public too; a `LINGER_NATIVE_DEPS_URL` secret or variable
points the build at another folder, and a secret keeps that address masked in
the log. Signing keys are written to files under the runner's temporary
folder, read only by the signing tools and removed after the build.

Set these under Settings → Secrets and variables → Actions of the repository
that runs the workflow:

| Name                            | Kind                 | Required                                  | Purpose                                                                                                                                                                                                                                           |
| ------------------------------- | -------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LINGER_NATIVE_DEPS_URL`        | secret (or variable) | no                                        | Folder serving the archives `apps/desktop/distribution/*.json` pins; the `native-deps` prerelease when unset. Each download is checked against its pin.                                                                                           |
| `LINGER_DIAGNOSTICS_UPLOAD_URL` | secret               | no                                        | https URL of the hosted diagnostics receiver ([diagnostics-upload.md](diagnostics-upload.md)) that the build carries. A secret, so the address stays masked in logs. Without it Send Diagnostics is hidden unless `config.json` names a receiver. |
| `RELEASE_REPO`                  | variable             | no                                        | `owner/name` that receives the release; `simplexai-labs/linger` when unset.                                                                                                                                                                       |
| `LINGER_RELEASE_TOKEN`          | secret               | when `RELEASE_REPO` is another repository | Fine-grained token for `RELEASE_REPO` only, with Contents: read and write. Not needed in simplexai-labs/linger itself.                                                                                                                            |
| `MACOS_DEVELOPER_ID_P12_BASE64` | secret               | official publish                          | Base64 of the Developer ID `.p12`. Required when publishing to `simplexai-labs/linger`; optional on forks or `publish=false` runs (ad-hoc signed without it).                                                                                     |
| `MACOS_DEVELOPER_ID_PASSWORD`   | secret               | with the `.p12`                           | Password of that `.p12`.                                                                                                                                                                                                                          |
| `MACOS_NOTARY_KEY_JSON`         | secret               | official publish                          | App Store Connect API key JSON; needs the Developer ID. Required when publishing to `simplexai-labs/linger`; optional on forks or `publish=false` runs.                                                                                           |
| `DESKTOP_UPDATE_KEY_PEM`        | secret               | official publish                          | Ed25519 private key (PEM) that signs `manifest.json` and Schema 3 `app-manifest.json`. Required when publishing to `simplexai-labs/linger`; on forks without it the release omits both manifests and installed apps are not offered it.           |
| `WINDOWS_SIGNING_P12_BASE64`    | secret               | no                                        | Base64 of an Authenticode `.p12`. Without it the setup program is unsigned.                                                                                                                                                                       |
| `WINDOWS_SIGNING_PASSWORD`      | secret               | with the `.p12`                           | Password of that `.p12`.                                                                                                                                                                                                                          |

### Bundled archives

The `native-deps` prerelease in simplexai-labs/linger holds every archive that
`apps/desktop/distribution/*.json` pins, under its file name; being a
prerelease, it never becomes the latest release. When a pin changes, upload the
new archive there before tagging:

```sh
gh release upload native-deps <archive> --repo simplexai-labs/linger
```

Apple inspects the archives inside a notarized app, so the macOS archives
(PostgreSQL and the voice tools) carry a Developer ID signature with the
hardened runtime on every Mach-O file inside them. Their builds leave only the
linker's ad-hoc signature, so after pinning a new macOS archive (uploaded as
above), sign it once with Actions → Sign macOS native archives → Run workflow
on the branch that pins it
([`.github/workflows/sign-macos-native-archives.yml`](../.github/workflows/sign-macos-native-archives.yml)).
It uses the `MACOS_DEVELOPER_ID_*` secrets, uploads each signed archive to
`native-deps` beside the original under the name with its new sha256, and
keeps the updated `distribution/darwin-*.json` files as the `distribution`
artifact. Commit those files on the branch; the run's summary gives the command:

```sh
gh run download <run-id> -n distribution -D apps/desktop/distribution
```

The workflow pushes nothing, because a commit pushed with its token would not
start the pull request's checks. Archives already signed are left alone. The
archive is signed once rather than at every release because installs unpack
each new sha256 into a folder of its own. A release with `MACOS_NOTARY_KEY_JSON`
stops before signing the app when a bundled archive still holds an unsigned
Mach-O file, and names this workflow.

On a Mac with the Developer ID `.p12`, the same signing runs locally (it asks
for the password; upload the new archives yourself):

```sh
scripts/ci/desktop-release.sh fetch-native darwin-arm64
cd apps/desktop && python3 packaging/mac/sign_native_archives.py --developer-id DeveloperID.p12
```

### First release in simplexai-labs/linger

1. Check that the `native-deps` prerelease has every pinned archive.
2. With the source in simplexai-labs/linger, push a prerelease tag first, then
   the release:

   ```sh
   git tag desktop-v0.16.36-rc.1 && git push origin desktop-v0.16.36-rc.1
   git tag desktop-v0.16.36 && git push origin desktop-v0.16.36
   ```

   From another repository, also set `LINGER_RELEASE_TOKEN` there and push
   the tags to that repository instead.

3. Check the draft release page, download each file and compare it with
   `SHA256SUMS.txt`, then publish the stable release with its notes:
   `scripts/ci/desktop-release.sh publish desktop-v0.16.36 --notes-file notes.md`
   (this also deletes matching `desktop-v0.16.36-rc.*` prereleases and tags; a
   standalone test prerelease can still be removed with
   `gh release delete desktop-v0.16.36-rc.1 --repo simplexai-labs/linger --cleanup-tag`).

### Physical Windows acceptance

This is a manual verification flow for real Windows machines; it does not run
in CI and does not gate releases. Use a digest-verified Windows Setup
candidate on a clean, ordinary-user desktop with working mouse and keyboard,
free disk, default Defender, and access from Windows to the configured external
model endpoint. Pre-stage the Setup; do not build on the test laptop. Codex CLI
and CC Switch are not prerequisites.

1. Install through the actual Setup UI and complete setup with the BYOK source
   (Pi) on the configured external model. Record signing/SmartScreen and setup
   independently. Confirm the Computer is online and its Pi catalog and
   workspace grant are ready.
2. Run one unique Room journey using
   [`room-journey.mjs`](../scripts/acceptance/room-journey.mjs).
   An aborted Run is a failure as soon as TeamHub persists it for the test
   message. Success requires a completed Run, its persisted reply linked to
   that Run with the matching SHA-256 digest, exact new file bytes, and the
   successful write and terminal events for that Run.
   Quit and reopen the installed Desktop, then verify that the configuration,
   Room reply, and file persist.
3. Test the real graphical uninstaller independently of the Room outcome.
   Record the app payload, per-user uninstall and startup registrations,
   shortcuts, process identities, listeners, and retained data checksums
   before and after. Exit code zero alone does not prove cleanup; report
   remaining payload, running processes or listeners, and any retry
   separately from the first attempt.

Keep fault injection and recovery matrices on disposable environments;
label Windows ARM and native Windows x64 evidence separately. Record build,
transfer, setup, operator wait, Room terminal detection, reopen, and uninstall
times separately to show where the next optimization belongs.

For the Room helper, set `LINGER_ACCEPTANCE_BASE_URL` (loopback),
`LINGER_ACCEPTANCE_OWNER_FILE` (private local owner JSON), and
`LINGER_ACCEPTANCE_COMPUTER_ID`; use `LINGER_ACCEPTANCE_MODEL` to select a
specific catalog entry and `LINGER_ACCEPTANCE_TIMEOUT_SECONDS` to override the
180-second budget. For one-command verification on the isolated host, set
`LINGER_ACCEPTANCE_CONTEXT_VIEWS` to the daemon's `context-views` directory and
`LINGER_ACCEPTANCE_AGENT_LOG_ROOT` to the Agent Service's log directory
containing `agents/`. Alternatively set an exact
`LINGER_ACCEPTANCE_WORKSPACE` and `LINGER_ACCEPTANCE_AGENT_LOG`. Paths for
evidence are absolute. Invoke `node scripts/acceptance/room-journey.mjs`.
Across hosts, `room_observed` means only the Run and persisted reply were
linked; verify the file bytes and Agent logs separately with
[`local-runner-message-evidence.mjs`](../scripts/local-runner-message-evidence.mjs)
(`node scripts/local-runner-message-evidence.mjs --run-evidence` with
`LINGER_ACCEPTANCE_FILE`, `LINGER_ACCEPTANCE_EXPECTED` or
`LINGER_ACCEPTANCE_EXPECTED_SHA256`, `LINGER_ACCEPTANCE_AGENT_LOG`, and
`LINGER_ACCEPTANCE_RUN_ID`).

## Release Files

| File                                                               | Contents                                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `Linger-<version>-macos-arm64.dmg`                                 | macOS 14.0 or later, Apple silicon                                                  |
| `Linger-<version>-macos-x64.dmg`                                   | macOS 14.0 or later, Intel                                                          |
| `Linger-<version>-linux-x64.tar.gz`                                | Linux x64 (requires glibc 2.35 or newer)                                            |
| `Linger-<version>-windows-x64-setup.exe`                           | Windows x64 per-user installer                                                      |
| `Linger-<version>-windows-x64-portable.zip`                        | Windows x64 folder to run without installing                                        |
| `Linger-<version>-macos-arm64.app.tar.gz`                          | macOS Apple silicon app the updater swaps in                                        |
| `Linger-<version>-macos-x64.app.tar.gz`                            | macOS Intel app the updater swaps in                                                |
| `manifest.json`, `manifest.json.sig`                               | only with the update key: legacy Schema 2 [auto-update](#auto-update) feed          |
| `app-manifest.json`, `app-manifest.json.sig`                       | unified Schema 3 manifest (with embedded `shell.packages` and `2+1` bundle digests) |
| `web-*.tar.zst`, `backend-*.tar.zst`, `node-native-deps-*.tar.zst` | changed `2+1` incremental update bundles for compatible existing clients            |
| `manifest-summary.json`, `changelog.json`                          | release bundle summary and structured bilingual in-app changelog feed               |
| `SHA256SUMS.txt`                                                   | SHA-256 of every file above                                                         |

Each package bundles the source package, PostgreSQL, voice tools, TeamHub and
the Native services as described in
[Packaging Details](#packaging-details).

## Auto-update

Installed apps update directly from GitHub's single `Latest` Release
(`apps/desktop/src/main/bundle-updater.ts` and
`apps/desktop/src/main/updater.ts`). Shortly after start and then periodically,
clients on the `stable` channel download
`https://github.com/simplexai-labs/linger/releases/latest/download/app-manifest.json`
and its `.sig`, verify the Ed25519 signature against `UPDATE_PUBLIC_KEY` in
`update-manifest.ts`, and decide cleanly from that single manifest:

- If `shellVersion >= manifest.compat.minShellVersion`: the client skips the
  full installer and downloads only the changed `2+1` `.tar.zst` bundle(s).
- If `shellVersion < manifest.compat.minShellVersion`: the client downloads the
  matching full shell package listed in `manifest.shell.packages` from the same
  release in one step.

Legacy clients (`0.2.4` and earlier) and Thin Client installs continue reading
`https://github.com/simplexai-labs/linger/releases/latest/download/manifest.json`
and its `.sig` (schema 2). Only a newer version is offered, and a release
without a manifest (404) is ignored. Since a prerelease never becomes the
latest release, only stable releases reach installed apps.

`manifest.json` (schema 2) names each platform's package of the same release
with its size and SHA-256:

```json
{
  "schema": 2,
  "version": "0.16.36",
  "packages": {
    "darwin-arm64": {
      "file": "Linger-0.16.36-macos-arm64.app.tar.gz",
      "sha256": "…",
      "size": 123
    },
    "darwin-x64": {
      "file": "Linger-0.16.36-macos-x64.app.tar.gz",
      "sha256": "…",
      "size": 123
    },
    "linux-x64": {
      "file": "Linger-0.16.36-linux-x64.tar.gz",
      "sha256": "…",
      "size": 123
    },
    "win32-x64": {
      "file": "Linger-0.16.36-windows-x64-setup.exe",
      "sha256": "…",
      "size": 123
    },
    "win32-x64-archive": {
      "file": "Linger-0.16.36-windows-x64-portable.zip",
      "sha256": "…",
      "size": 123
    }
  }
}
```

The app downloads the package from `releases/download/desktop-v<version>/` and
checks its size and SHA-256 while downloading. The feed and the package are
fetched with Node's own HTTP client (`update-fetch.ts`), not `fetch`: the
undici in Electron's Node throws an uncaught assertion, shown as a crash
dialog, when a server closes a `Connection: close` response while a slow disk
holds the download back. A dropped connection deletes the partial file and
fails the check, which is retried after five minutes, backing off up to an
hour. What happens next depends on how Linger was installed:

| Install                 | Update                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS `Linger.app`      | The archive is unpacked in the updates folder (or beside the app when installed on another volume). "Restart to Update" waits for running tasks, swaps the bundle and relaunches.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Windows setup program   | When `win32-x64-archive` is present in the manifest, the portable zip is unpacked in the background beside the install folder and its runtime assets are pre-staged before announcing ready; "Restart to Update" waits for running tasks, launches a copied `apply-windows-update` helper outside the install folder, and quits (keeping warm local services running) so the helper swaps the folders atomically and relaunches `Linger.exe`. Older clients and manifests without `win32-x64-archive` fall back to `win32-x64` (`setup.exe` with `/update /relaunch`, details below). |
| Windows portable folder | No download: the tray offers "Download Linger <version>…", which opens the release page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Linux                   | The same as the portable folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

On Windows, `manifest.json` keeps `win32-x64` pointing at `setup.exe` for
backward compatibility with earlier installed releases while adding
`win32-x64-archive` pointing at `Linger-<version>-windows-x64-portable.zip`.
The background archive swap helper preserves `Uninstall Linger.exe` and
`resources\stops-services`, retries directory renames across transient locks,
rolls back automatically and relaunches the previous version if promotion
fails, updates `DisplayVersion` in the per-user uninstall key when
`InstallLocation` matches, and writes diagnostics to `<userData>/logs`.
When falling back to `setup.exe`, `/update` runs the setup program in passive
mode: it shows only its progress page, titled "Updating Linger to <version>...",
and needs no click. It closes by itself when the files are in place, and
`/relaunch` starts the new Linger. If a file stays locked, the same "Linger is
running ... Retry" question as in a normal install appears, and Retry stops
Linger's services again. After Cancel, or a file the setup could not write, the
setup says Linger was not updated: if it had not replaced any file yet it starts
the earlier Linger, which offers the update again; otherwise it names the setup
program to run again. The install stays per user without administrator rights.
`/S` still installs with no window at all, for scripted installs.

A system notification announces each new version once, and the tray shows the
state; after a failure "Try Updating Again" checks at once. The account menu
in the window (the avatar at the bottom left) shows the app's version and the
same state through `window.lingerDesktop.update`: "Restart to Update",
"Download Update" for the release page, and "Try Again" call the same updater,
and a dot on the avatar marks an update that is ready or available. A browser
shows none of this. The local
services need no update of their own: the first launch of a newer app moves
them to its source package (see LocalServer in
[the desktop guide](../apps/desktop/AGENTS.md)).

`updateFeedUrl` in the desktop config (`config.json` in the app's data
folder) points the app at another releases URL with the same layout, such as
`https://github.com/<owner>/<repo>/releases`; it must be https and its
manifest must be signed by the same key.

### Signing key

The `release` job signs both `manifest.json` (`desktop-release.sh manifest`)
and Schema 3 `app-manifest.json` (`build-app-bundles.mjs --mode assemble-manifest`)
with `DESKTOP_UPDATE_KEY_PEM` after all three packages and `2+1` bundles are
built, and refuses a key whose public half is not `UPDATE_PUBLIC_KEY`, since
installed apps would reject its signature. Official `simplexai-labs/linger`
publishes fail fast when the secret is missing; on forks without the secret,
the job logs a warning and publishes the release without either manifest. Make
a new pair only when the key is lost, and ship the new public key in a release
first:

```sh
openssl genpkey -algorithm ed25519 -out ed25519.pem
openssl pkey -in ed25519.pem -pubout
```

Apps of 0.1.2 and older read their update feed from the connected server and
are not offered GitHub releases; install one release by hand there.

## Local Build

On Linux x64 with Docker, Node, pnpm, Go and Python 3:

```sh
DESKTOP_VERSION=0.16.36-rc.1 RCODESIGN=/path/to/rcodesign \
  scripts/ci/desktop-release.sh build darwin-arm64
DESKTOP_UPDATE_KEY=/path/to/ed25519.pem \
  scripts/ci/desktop-release.sh manifest .linger-runtime/desktop-release/assets 0.16.36-rc.1
scripts/ci/desktop-release.sh checksums .linger-runtime/desktop-release/assets 0.16.36-rc.1
```

With the archives already in `LINGER_NATIVE_POSTGRES_DIR` (default
`~/.cache/linger-desktop`), `LINGER_NATIVE_DEPS_URL` is not needed.
`manifest` needs both macOS app archives, the Linux archive and the setup program
of that version; `checksums` refuses a folder without both macOS DMGs, the Linux
archive and the setup program.

## Packaging Details

Paths in this section are relative to `apps/desktop/`, except
`scripts/prepare-native-*.mjs`, `scripts/source-native.mjs`,
`scripts/installs/`, and `packages/local-installation/`, which are in the
repository root.

### Source Package

Release builds bundle a minimal source skeleton inside the app and compile the
Native runtime and TeamHub binaries from a full source archive of the same
commit. Produce both from the release tag in the repository root:

```sh
SOURCE_ARCHIVE_REF=v1.2.3 \
SOURCE_ARCHIVE_URL_BASE=https://github.com/simplexai-labs/linger/releases/download/v1.2.3 \
  make source-archive
node scripts/prepare-source-archive.mjs --ref v1.2.3 --mode minimal \
  --output .linger-runtime/source-archive/shipped
```

`scripts/ci/desktop-release.sh` sets `LINGER_SOURCE_ARCHIVE_FILE` to the
`--mode minimal` archive (an 8-file runtime skeleton shipped inside the app so
installers do not need to ship or unpack the full repository) and sets
`LINGER_BUILD_SOURCE_ARCHIVE_FILE` to the full archive so `node build.mjs`
compiles TeamHub and the Native runtime from it while recording the shipped
skeleton's digest. Alternatively, set `LINGER_SOURCE_ARCHIVE_URL` (https) and
`LINGER_SOURCE_ARCHIVE_SHA256` from `source-archive.json` to download the source
package at install time; one commit always gives the same digest. Without
either (and without `LINGER_CHECKOUT`) the build does not offer a local install.

The staged Computer tools (`cli/computer-tools/` and `runtime/bin/node`) also
ship the bundled Pi 1.5.2 runtime (`cli/computer-tools/bin/pi`, or `bin/pi.exe`
on Windows) running on the bundled Node.js runtime, so local setup and the
Daemon can use Pi immediately without downloading npm packages while still
preferring a user-installed or newer harness-managed Pi when present.

A downloaded source package can have a dependency store for each platform
beside it, so the native install of its packages needs no registry. Build it
from the same tag, on the platform it serves, and set
`LINGER_SOURCE_DEPENDENCIES_URL` and `LINGER_SOURCE_DEPENDENCIES_SHA256` from
`source-dependencies-<target>.json` for that platform's build:

```sh
SOURCE_ARCHIVE_REF=v1.2.3 \
SOURCE_ARCHIVE_URL_BASE=https://github.com/simplexai-labs/linger/releases/download/v1.2.3 \
  make source-dependencies
```

`SOURCE_DEPENDENCIES_TARGET` builds another platform's store instead (the
`source-dependencies` CI job does this on Linux). Such a store skips install
scripts, so the install still compiles or downloads native modules such as
better-sqlite3. The desktop downloads the store after the source package
(resuming an interrupted download) and unpacks it into
`.linger-runtime/pnpm-store` of the source; when that fails it logs
`local_server.dependencies_failed` and the installer downloads the packages
itself.

`LINGER_SOURCE_ARCHIVE_MIRRORS` and `LINGER_SOURCE_DEPENDENCIES_MIRRORS` list
other https hosts serving the same files, separated by spaces. The desktop moves
to the next one when a host fails or stalls, and the SHA-256 still decides.

Native installs also need the publisher's pinned localmodels tool and native
PostgreSQL package for the target. They are pinned in
`distribution/<target>.json`, in the shape `packages/local-installation/src/native-dependencies.ts` reads
(`platform`, `arch`, `localmodelsTool`, `nativeSources`, `voiceTools`, each
source with an optional `mirrors` list of https URLs for the same file). The build copies the
file of its target (`LINGER_DESKTOP_DAEMON_TARGETS`, else this machine) beside
the bundled installer, which reads it at start; `LINGER_DESKTOP_DISTRIBUTION`
names another file instead. A source with `file` (Windows) instead of `url`
names an archive the app ships: the build copies it from
`LINGER_NATIVE_POSTGRES_DIR` (default `~/.cache/linger-desktop`) to
`dist/installer/native/` after checking its size and sha256, and the installer
checks them again before extracting it, as it does for a download. Where the
file has no PostgreSQL for the computer, or the bundled archive is missing,
the setup page does not offer installing on this computer. `src/main/distribution.test.ts` checks that each file holds its
target's PostgreSQL and the localmodels release `scripts/installs/stack.sh`
pins.

When the release bundles a localmodels kit, `desktop-release.sh` verifies its
size, SHA-256, and packaged JSON manifests (`scripts/ci/check-localmodels-kit-downloads.mjs`)
during `fetch-kit`, `compile`, and staging, rejecting non-HTTPS URLs, embedded
credentials, non-public/multicast IP addresses, and local-only or internal host
names (demo fixtures under `fixtures/` keep loopback endpoints only). The same
checks apply to cached kits, fresh downloads, and pre-populated kit directories.

### Computer Tools

The daemon offers Agents browser and computer-control tools only when it
finds `cli/computer-tools/` (with its frozen `manifest.json`) and
`runtime/bin/node` two folders above its executable
(`localtools.Installed` in `apps/computer/local-daemon`). The app runs the
daemon from `resources/computer/`, so every package carries them as
`resources/cli/computer-tools/` and `resources/runtime/` (on macOS under
`Contents/Resources/`). Without them the daemon still starts and logs
`computer_tools.missing` in `computer-daemon.log`. On Windows,
`packaging/win/package.py` also downloads, SHA-256-verifies, and unpacks
portable PowerShell 7.6.10 LTS (`PowerShell-7.6.10-win-x64.zip`, cached in
`~/.cache/linger-desktop`, optional `PWSH_MIRROR` override) into
`resources/runtime/pwsh/pwsh.exe`, and PortableGit 2.56.0.4
(`PortableGit-2.56.0.4-64-bit.7z.exe`, cached in `~/.cache/linger-desktop`,
optional `GIT_BASH_MIRROR` override) into
`resources/runtime/git-bash/bin/bash.exe`. The Daemon appends both bundled
runtimes to Windows Runtime `PATH` as fallbacks and passes the resolved Git
Bash executable explicitly to Pi's Windows `bash` tool so WSL's
`System32\bash.exe` cannot intercept it.

`build.mjs` stages them for each daemon target into
`dist/computer-tools/<target>/` (`scripts/stage-computer-tools.mjs`) with
`scripts/computer-tool-bundle.mjs`, the code and pins of the Local Computer
dependency package: the Node.js archive checksums in
`scripts/local-computer-node-distributions.mjs`, the Cua driver checksums in
`apps/computer/scripts/bundle-computer-tools.mjs` and the frozen pnpm
lockfile. The package includes the pinned QuickJS JavaScript engine and its
WebAssembly binary for `computer.ui_exec`. The validator checks the engine
version and requires its files in the manifest. A source build keeps staged
tools that still validate against the manifest and the Node.js pin, and links
`dist/computer/cli` and `dist/computer/runtime` to this machine's tools; delete
`dist/computer-tools/` to stage them again. `packaging/computer_tools.py`
copies them into the app, checks them with the same validator and checks the
finished `.tar.gz`, `.zip` or update archive for them; a package without them
fails.
On macOS the tools' Node.js is signed with `node-entitlements.plist`, and Cua's
driver (`CuaDriver.app` and the standalone `cua-driver`) keeps Cua's own
Developer ID signature. Standalone installations grant permissions to CuaDriver.
Packaged Linger runs the embedded driver with Linger's permissions.
Deploy TeamHub before distributing this Desktop build, including on self-hosted
installations. If an older TeamHub issued a CuaDriver card for this Desktop,
request a fresh card after upgrading TeamHub.

When enabling Linger in System Settings under Screen Recording, choose
**Quit & Reopen** if macOS offers it. If you chose **Later** and the card
still asks you to open Settings, quit Linger completely and reopen it.
This restarts the embedded driver with the new grant.

Compressed, they add about 66 MB to the Linux archive, 73 MB to the
Windows zip, 46 MB to the Windows setup program and 115 MB to the macOS disk
image, most of it Node.js and the universal Cua driver.

### Release

Each desktop target (`darwin-arm64`, `darwin-x64`, `linux-x64`, `win32-x64`) gets its own distribution
file and build. For one release:

1. Make the source package as above and upload it. On a host of each target,
   make its dependency store and upload it beside the package.
2. On a host of each target, build the PostgreSQL package with
   `node scripts/prepare-native-postgres.mjs --output DIR --base-url URL`; it
   refuses to cross-build. Before uploading, check `initdb`, a connection and
   `CREATE EXTENSION vector` against a private data directory. Upload the
   `.tar.gz` to `URL` and keep `postgres-<target>.json` from `DIR`. Windows
   repackages the pinned EDB binaries, builds only pgvector and adds the
   Visual C++ runtime the EDB zip leaves out, so run it there from an x64
   Native Tools Command Prompt for Visual Studio. The installer accepts only
   credential-free HTTPS URLs, so `URL` must be the HTTPS CDN.
3. For a new PostgreSQL or localmodels release, update
   `distribution/<target>.json`: `localmodelsTool` for the localmodels
   release `scripts/installs/stack.sh` pins, and `nativeSources` holding that target's
   `postgres-<target>.json` object. `localmodelsTool.runtimeVersions` and
   `runtimeBaselines` copy that release's `release.json` fields of the same
   names: the Codex, Claude and Pi versions it installs, and the oldest of each
   it reuses instead. `distribution.test.ts` checks them against the
   `STACK_RUNTIMES` and `STACK_RUNTIME_BASELINES` pins in
   `scripts/installs/stack.sh`, and the Computer Daemon's Go tests fail when
   one is below the Daemon's minimum.
4. Build with `LINGER_DESKTOP_DAEMON_TARGETS` set to the target and the source package
   (`LINGER_SOURCE_ARCHIVE_FILE`, or the URL and SHA256, plus the target's
   `LINGER_SOURCE_DEPENDENCIES_URL` and SHA256) set, then package (`packaging/mac/package.py
--arch arm64` for macOS, `packaging/linux/package.py` for Linux).
5. Check the package on a clean computer: Install with the recommended
   source ends on "Linger is ready" and Open Linger shows the local server,
   signed in, with this computer connected.

Official releases come from the public simplexai-labs/linger repository: a
`desktop-v<version>` tag pushed there runs steps 4 and the packaging for
`darwin-arm64`, `darwin-x64`, `linux-x64` and `win32-x64` in GitHub Actions and publishes a
linger GitHub Release with `SHA256SUMS.txt`; see
[How the workflow runs](#how-the-workflow-runs). The workflow
fetches the bundled archives from the assets of the `native-deps` prerelease
there, so upload a new pinned archive to it before tagging.

The Mac app needs macOS 14.0 or later: the bundled PostgreSQL and the
`@livekit/av-darwin-arm64` ffmpeg are built for 14.0 (their Mach-O
`LC_BUILD_VERSION` minimum), the pinned Node.js 26 for 13.5 and Electron for
13.0. `packaging/mac/package.py` writes it as `LSMinimumSystemVersion`, so an
older macOS refuses to open the app, and `MIN_MACOS` in
`apps/desktop/src/main/local-server.ts` keeps the same value: LocalServer
refuses to fetch Node.js or run the installer on an older macOS and says
"Linger needs macOS 14.0 or later" instead. `prepare-native-postgres.mjs`
pins `MACOSX_DEPLOYMENT_TARGET=14.0` on macOS so PostgreSQL's minimum stays
14.0 regardless of the host macOS version. Check every Mach-O file of a new pinned binary
(`otool -l`, `minos`) before raising or lowering the value in both places.

The Developer ID signature carries the hardened runtime, which needs an
entitlement in `packaging/mac/entitlements.plist` for each protected device
the app uses, and `PRIVACY_USAGE` in `packaging/mac/package.py` holds the prompt
text macOS shows. Without `com.apple.security.device.audio-input` macOS
neither asks for the microphone nor refuses it: voice and recordings get a
live track of silence. An ad-hoc build has no hardened runtime and works
either way, so check such a change on a Developer ID build.

Windows, Linux x64 and Apple silicon bundle PostgreSQL in the app instead
(`file` in `distribution/<target>.json`; 35 MB on Windows, 10–12 MB
elsewhere), so Native works without the CDN. Put the pinned archives in
`LINGER_NATIVE_POSTGRES_DIR` before `node build.mjs`; the build fails without
them. To download it instead, replace `file` with the HTTPS `url` once it is on
the CDN. `postgres.exe` refuses a token with Administrators enabled, so an
elevated Linger ("Run as administrator", the built-in Administrator) starts it
from a copy of its token with that group disabled, as `pg_ctl` does. Native
PostgreSQL still refuses root elsewhere.

Every target also bundles the voice tools (`voiceTools`, about 40 MB each):
the official LiveKit server release (Apple silicon: built from the tagged
source with the pinned Go, since LiveKit publishes no macOS binary; without
cgo, so its vendored go-osstat reports an idle CPU, which only matters when
LiveKit spreads rooms over several servers) and a
static LGPL ffmpeg/ffprobe (Linux and Windows: built from the FFmpeg release
in the pinned Alpine image, Windows with MinGW-w64; Apple silicon: the
pinned serversideup LGPL build, which links OpenSSL statically). Make them on
Linux with `node scripts/prepare-native-voice-tools.mjs --target <target>
--output DIR` (Docker; Go for Apple silicon), copy the archive to
`LINGER_NATIVE_POSTGRES_DIR` and `voice-tools-<target>.json` from `DIR` into
`voiceTools`. The build is reproducible except for the Go toolchain download,
and it checks the versions, the ffmpeg components the voice workers use,
static linking and the Mach-O signatures. Licenses ship in `licenses/` of the
archive. On every install and start, whether or not a voice key is saved,
Native places the component's `bin` under `tools/native/components` first on
the services' `PATH`, passes it to TeamHub as `TEAMHUB_VOICE_TOOLS_BIN`
(TeamHub resolves `ffmpeg`/`ffprobe` lazily from it, and the voice workers run
them from `PATH`), and runs `livekit-server` as the `livekit` Native service:
HTTP and WebSocket signalling on one free `127.0.0.1` port and media on one
free UDP port (bound to `127.0.0.1` on macOS and Linux, and to local interfaces
alongside `127.0.0.1` with ICE-Lite on Windows because Windows blocks
cross-scope UDP between WebRTC's non-loopback sockets and `127.0.0.1`; ICE-Lite
keeps LiveKit from adding default public STUN servers when `node_ip` is unset,
while signalling stays loopback-only so LAN peers cannot obtain ICE
credentials; binding non-loopback UDP on Windows can trigger a Windows Defender
Firewall prompt and single-port UDPMux snapshots local interfaces at startup so
network changes require restarting LiveKit), both kept with the generated API
key and secret in the owner-only `livekit.env` of the instance, logs in
`native/logs/livekit.log`. On a cold first install where the archive is not yet
extracted (and no voice provider key is configured), a detached background
installer worker extracts and verifies the voice tools asynchronously while the
main install temporarily holds LiveKit's loopback HTTP port so foundation
services cannot claim it, then releases the port and signals the worker to
start `livekit-server` once the core services are ready; subsequent starts
reuse the extracted tools directly. ICE over TCP stays off because
LiveKit binds it on every interface. Without the tools for the computer, or
when they fail to prepare, Native logs it, keeps voice off, gives TeamHub
`TEAMHUB_VOICE_MEDIA=off` and finishes the install. The macOS tools live in
the archive, outside the app's signature, like PostgreSQL; their Mach-O files
are signed with the Developer ID before the archive is pinned (see
[Bundled archives](#bundled-archives)).

A build with a source package for `win32-x64`, `linux-x64`, `darwin-arm64` or `darwin-x64`
also ships TeamHub prebuilt (`scripts/build-teamhub.mjs`): build.mjs
cross-compiles `teamhub`, `migrate` and `account` from that package (`go` in
PATH, `CGO_ENABLED=0`) into `dist/installer/native/teamhub-<target>/` with a
`manifest.json` of their sha256, the package's sha256 and the commit
`git archive` recorded in it; a downloaded package
(`LINGER_SOURCE_ARCHIVE_URL`) is fetched for this. The package scripts
refuse binaries that do not match the manifest or the bundled package
(`packaging/native_bundle.py`). The desktop copies them into the unpacked source
(`.simplexai-runtime/prebuilt/`), the installer checks them again and then
skips the Go download, and `scripts/source-native.mjs` runs them (checking the
sha256 before each start) instead of `go run` / `go build`. In a full source
checkout during development, missing or unverified binaries fall back to
downloading Go and compiling from source; release packages ship the minimal
offline source skeleton and fail fast if the prebuilt binaries are missing or
corrupted.

The same targets ship the services Native runs, built from that package
(`scripts/build-native-runtime.mjs`): Web's production files and Node
Services bundled with esbuild beside the node_modules it loads at runtime,
in `dist/installer/native/runtime-<target>/` with a `manifest.json`
(schema 1). Windows and Linux ship `runtime.tar.zst`, and Apple silicon
ships the `runtime/` folder unpacked because the app's signature must cover
every Mach-O file. Rather than shipping a second copy of Node.js inside
`runtime-<target>/`, `manifest.json` records `node.shared: true` with the
expected path, byte size and sha256 of the pinned Node.js already bundled
with Computer tools (`resources/runtime/bin/node` or
`resources/runtime/bin/node.exe`), which `packaging/native_bundle.py`
verifies on every target. On Apple silicon, `packaging/mac/package.py`
signs the unpacked `runtime/` binaries and the shared
`resources/runtime/bin/node` with the app (Node.js with
`node-entitlements.plist`: JIT, and native modules under the hardened
runtime its release signature keeps), records the signed bytes in both
manifests and seals them with a shallow signature. The desktop unpacks or
copies the services into `.simplexai-runtime/offline/` of the source and
copies and sha256-verifies the shared Node.js binary into its own folder,
removing `com.apple.quarantine` on macOS; `checkNativeRuntime` then
verifies every file, and Native installs no packages and needs no registry. On
Linux the services need glibc 2.35 (Ubuntu 22.04, Debian 12), like the
PostgreSQL build; because release packages ship the minimal offline source
skeleton without source files to compile from the network, systems with an
older glibc fail fast with an explicit glibc 2.35 error (while full development
checkouts without bundled services can still install from source). Model data
(Voice) is not bundled: Node Services downloads it on first use. Dependencies
the services never load are left out too: officeparser imports its OCR
engine, tesseract.js, only for OCR, which document extraction never asks for.

## Prerelease 2+1 App Bundle Releases (`beta` / `canary`)

All **stable** releases ship through
[`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml)
(`desktop-v<version>`) into ONE unified `Latest` GitHub Release containing both
full installers and changed `2+1` incremental bundles. Standalone `app-v*`
releases are restricted to **prerelease** channels (`beta` and `canary`) via
manual `workflow_dispatch` on
[`.github/workflows/app-release.yml`](../.github/workflows/app-release.yml)
(there is no `app-v*` tag push trigger, and non-prerelease / `stable` inputs
are rejected):

```sh
gh workflow run app-release.yml --ref main \
  -f version=0.2.6-beta.1 \
  -f channel=beta \
  -f min_shell_version=auto \
  -f rollback_safe=true \
  -f rollout_percent=100 \
  -f publish=true
```

- **Changed-only builds and uploads (shared pipeline)**: Both
  `desktop-release.yml` and `app-release.yml` call
  [`.github/actions/app-bundle-build`](../.github/actions/app-bundle-build/action.yml)
  and [`scripts/ci/unified-release-plan.mjs`](../scripts/ci/unified-release-plan.mjs)
  to compare per-module `inputHash` values
  (`apps/desktop/scripts/compute-bundle-inputs.mjs`), skipping builds for
  unchanged modules and deduplicating rebuilt `.tar.zst` archives by content
  SHA-256 (`apps/desktop/scripts/build-app-bundles.mjs`).
- **Prerelease channel pointer layout**: `app-release.yml` publishes changed
  `.tar.zst` archives to an immutable prerelease `app-v<version>` first, then
  updates the floating prerelease pointer (`channel-beta` or `channel-canary`)
  with the signed Schema 3 `app-manifest.json`, `app-manifest.json.sig`, and
  `changelog.json`. Keeping both tags marked `--prerelease` ensures
  `releases/latest` always remains the newest unified stable
  `desktop-v<version>` release.
- **Structured bilingual changelog**:
  [`docs/changelog/releases.json`](changelog/releases.json) is the single
  source of truth for both client release-note feeds (`changelog.json`, built
  into `desktop-release.yml`, `app-release.yml`, and desktop offline snapshots)
  and GitHub Release Markdown notes (`scripts/ci/changelog.mjs render-notes`).
  Running `scripts/ci/desktop-release.sh publish desktop-v<version>` without
  `--notes-file` renders the release notes directly from that catalog.

## Linger Canary

**Linger Canary** (`LINGER_FLAVOR=canary`) is a fully isolated pre-release
flavor for internal and early-access testing before cutting an official
`desktop-v*` release from `main`. Canary builds are defined in
[`apps/desktop/flavors.json`](../apps/desktop/flavors.json), packaged by the
same scripts, tested by the same three-platform smoke suites, and hosted on
Cloudflare R2 at `https://canary.heylinger.com` — **never** on GitHub Releases
and never sharing an update signing key or local runtime state with stable
`Linger`.

### Side-by-side isolation summary

| Layer                                | Stable (`Linger`)                                        | Canary (`Linger Canary`)                                                                                            |
| ------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| macOS app & bundle ID                | `Linger.app` (`com.simplexai.linger.desktop.preview`)    | `Linger Canary.app` (`com.simplexai.linger.desktop.canary`)                                                         |
| Windows install dir, registry, AUMID | `%LOCALAPPDATA%\Programs\Linger`                         | `%LOCALAPPDATA%\Programs\Linger Canary` (`Linger Canary.lnk`, separate Uninstall key & AUMID)                       |
| Linux desktop entry & archive        | `linger.desktop`, `Linger-<ver>-linux-x64.tar.gz`        | `linger-canary.desktop`, `Linger-Canary-<ver>-linux-x64.tar.gz`                                                     |
| Electron `userData`                  | `Linger`                                                 | `Linger Canary`                                                                                                     |
| Local stack home & PostgreSQL        | `~/.simplexai`                                           | `~/.linger-canary`                                                                                                  |
| Default workspace                    | `~/Linger`                                               | `~/Linger Canary`                                                                                                   |
| Default Computer name                | `<hostname>`                                             | `<hostname> (Canary)`                                                                                               |
| Web port & LAN bind                  | `3000+`, `:7787`                                         | `3100+`, `:7797`                                                                                                    |
| Session cookie                       | `teamhub_session`                                        | `teamhub_session_canary`                                                                                            |
| Legacy Simplex migration             | Enabled                                                  | Disabled                                                                                                            |
| Auto-updater feed & key              | GitHub Releases (`UPDATE_PUBLIC_KEY`) + V2 BundleUpdater | `https://canary.heylinger.com` (`DESKTOP_CANARY_UPDATE_KEY_PEM`), Shell updater only (`enableBundleUpdater: false`) |

### One-time Cloudflare R2 and secrets setup

1. Create a Cloudflare R2 bucket (for example `linger-canary`) and attach the
   custom domain `canary.heylinger.com` (public read access, TLS enabled).
2. Generate a dedicated Ed25519 key pair for Canary updates (never reuse
   `DESKTOP_UPDATE_KEY_PEM`):

   ```sh
   openssl genpkey -algorithm ED25519 -out canary-update.pem
   ```

3. Add these GitHub Actions secrets on `simplexai-labs/linger` (Settings →
   Secrets and variables → Actions):

   | Secret                          | Purpose                                                                                                                                                          |
   | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `DESKTOP_CANARY_UPDATE_KEY_PEM` | Private Ed25519 PEM for signing Canary `manifest.json`; the workflow derives and embeds the matching SPKI public key at compile time and refuses the stable key. |
   | `CANARY_R2_ENDPOINT`            | Cloudflare R2 S3-compatible endpoint (`https://<account-id>.r2.cloudflarestorage.com`).                                                                          |
   | `CANARY_R2_BUCKET`              | Target R2 bucket name (for example `linger-canary`).                                                                                                             |
   | `CANARY_R2_ACCESS_KEY_ID`       | R2 API token access key ID with Object Read & Write on `CANARY_R2_BUCKET`.                                                                                       |
   | `CANARY_R2_SECRET_ACCESS_KEY`   | Matching R2 API token secret access key.                                                                                                                         |

   Optionally set repository variable `CANARY_FEED_URL` if testing another
   domain (defaults to `https://canary.heylinger.com`). The workflow forwards
   it into `DESKTOP_UPDATE_FEED_URL` during compilation and packaging so built
   Canary clients, update feeds, and the R2 portal all stay aligned on the same
   HTTPS origin (without interfering with runtime `LINGER_UPDATE_FEED_URL`
   overrides used during local update testing).

### Team collaboration workflow (`main` → `canary` → stable release)

The primary goal of Canary is to validate changes already merged into `main` in
a real packaged desktop app before cutting an official `desktop-v*` release:

1. **Normal development stays on `main`**: Every contributor opens PRs against
   `main` as usual (`main` remains the single source of truth for code review,
   CI checks, and database migration ordering).
2. **Pre-release Canary cut (tag-triggered on the `canary` branch)**:
   Canary packaging lives on the `canary` branch (`main` stays free of Canary
   packaging commits). Rebase `canary` onto `origin/main` (`git checkout canary && git rebase origin/main && git push --force-with-lease origin canary`), then push an annotated
   `desktop-canary-v<X.Y.Z>-canary.<N>` tag (matching `main`'s `desktop-v<X.Y.Z>`
   convention with the upcoming target release version and incrementing `<N>`):

   ```sh
   git tag -a desktop-canary-v0.2.4-canary.1 -m "- Verify side-by-side install and self-update"
   git push origin desktop-canary-v0.2.4-canary.1
   ```

   - Pushing `desktop-canary-v*` automatically triggers
     [`.github/workflows/canary-release.yml`](../.github/workflows/canary-release.yml)
     without needing the workflow file on `main` and without triggering
     `desktop-release.yml` (`desktop-v*`).
   - The workflow builds macOS arm64 (signed & notarized), Windows x64, and
     Linux x64 with `LINGER_FLAVOR=canary`, runs all three smoke suites, signs
     `manifest.json` with `DESKTOP_CANARY_UPDATE_KEY_PEM`, uploads versioned
     files under `download/desktop-v0.2.4-canary.1/` first, updates
     `latest/download/*`, `changelog.json`, `releases.json`, and `index.html` on
     `https://canary.heylinger.com/` (rendering the annotated tag message under
     `QA Focus Notes`), and then runs
     `scripts/ci/canary-r2-publish.mjs prune --keep 4` to delete older
     `download/desktop-v*/` prefixes (always keeping the newly published version
     plus up to 3 recent versions so total bucket usage stays comfortably inside
     Cloudflare R2's 10 GB/month free storage tier, while `releases.json`
     `publishedVersions` continues preventing version-number reuse).
   - Existing Canary testers auto-update automatically; new testers download
     directly from `https://canary.heylinger.com/`.

3. **Fix regressions on `main`, rebase `canary`, and tag `<N+1>`**: If QA finds a
   defect in `0.2.4-canary.1`, merge the fix PR into `main`, rebase `canary`
   onto `origin/main`, push `canary`, and tag `desktop-canary-v0.2.4-canary.2`.
4. **Promote to official release**: Once the latest `0.2.4-canary.N` passes QA,
   tag `desktop-v0.2.4` on the exact verified commit on `main` and publish the
   official release via
   [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml).

#### Optional: previewing an unmerged PR on Canary

When a contributor wants internal testers to try a high-risk PR before merging
to `main`:

- Merge or cherry-pick the feature branch onto a temporary test commit on top of
  `canary`, push `canary`, and push an annotated `desktop-canary-v0.2.4-canary.N`
  tag; once the trial concludes, drop only the preview commits and rebase every
  other `canary`-only commit onto `origin/main`, then
  `git push --force-with-lease origin canary`. Those other commits carry the
  Canary flavor, this release pipeline, and its release guards, none of which
  `main` has, so dropping one silently removes that behavior. Before pushing,
  compare `git log --oneline origin/main..canary` with the previous `canary`
  and confirm that only the preview commits are gone.
- A preview PR must not carry SQL migrations: land the migration on `main`
  first, then preview the rest on Canary. goose skips a version it has
  already recorded and refuses an unapplied version below the highest applied
  one, so a migration shipped ahead of `main` breaks Canary databases once
  `main` gains another migration.
- **Database migration, concurrency, and version-immutability guardrails**:
  Never reuse or downgrade a `-canary.<N>` version number. All
  `publish=true` runs of `.github/workflows/canary-release.yml` serialize on a
  single channel-wide concurrency group (`canary-desktop-release-publish`), and
  both `prepare` and `publish-r2` run `scripts/ci/canary-r2-publish.mjs check-migrations`
  before building and again immediately before uploading:
  - Enforces that `HEAD` contains every active post-baseline migration from
    `origin/main` (preventing Goose out-of-order gaps when `main` advances
    before a Canary cut).
  - Rejects any migration SQL in `HEAD` that `origin/main` lacks or holds with
    different bytes, even above `main`'s highest version.
  - Fetches `${CANARY_FEED_URL}/releases.json` fail-closed (only a verified
    HTTP `404` counts as a first-ever publish; timeouts, `5xx`, or malformed
    JSON abort the release) and verifies `HEAD` preserves all migrations from
    the previously published Canary commit unless `allow_migration_reset=true`
    is explicitly passed after notifying testers to reset `~/.linger-canary`.
  - Refuses overwriting an already-published Canary version across both
    `releases.json` / `manifest.json` HTTP checks and direct R2 prefix
    inspection (`download/desktop-v<version>/`, permitting retries only when
    `SHA256SUMS.txt` matches identically).

### Operational guardrails

- **Protect the `canary` branch and `canary-release` GitHub Environment**: Add a
  GitHub branch ruleset on `canary` limiting direct pushes and force-pushes to
  release maintainers. Maintainers still need force-with-lease permission to
  reset `canary` back to `origin/main` after any temporary unmerged PR preview,
  while preventing accidental unreviewed pushes or migration collisions. The
  publishing jobs (`prepare-publish` and `publish-r2`) run inside the protected
  `canary-release` GitHub Environment whose deployment policy restricts
  execution to `desktop-canary-v*` tags and `canary` (and where repository
  admins can also scope the 5 Canary secrets directly).
- **Cross-flavor data directory protection**: Desktop writes a `.linger-flavor`
  marker into each local installation home and refuses (in setup folder picking,
  background pre-staging, install, and startup) to take over a sibling flavor's
  default directory (`~/.simplexai` vs `~/.linger-canary`), a directory marked
  for another flavor, or an unmarked pre-existing stable installation.
- **Do not set user-level `LINGER_HOME` or `LINGER_DESKTOP_USER_DATA` on Windows
  test machines**: Explicit environment variables override flavor defaults in
  both Stable and Canary. A machine- or user-wide `LINGER_HOME` or
  `LINGER_DESKTOP_USER_DATA` variable on Windows will force both apps onto the
  same directory and break isolation.
- **Side-by-side local resource footprint**: Running Stable and Canary
  simultaneously runs two PostgreSQL instances, two Node Services processes,
  and two LiveKit servers. Avoid running heavy local LLM inference on both
  instances at the same time on machines with constrained RAM or GPU VRAM.

### Pre-release acceptance checklist

Before approving a Canary cycle or shipping Canary infrastructure changes:

1. **Side-by-side coexistence (macOS / Windows / Linux)**: Install `Linger Canary`
   beside an existing stable `Linger` installation and launch both at once.
   Verify distinct app icons, amber top-right tray pip on Canary, `Linger Canary`
   window titlebar, separate ports (`3000` vs `3100+`), separate cookies
   (`teamhub_session` vs `teamhub_session_canary`), separate homes
   (`~/.simplexai` vs `~/.linger-canary`), and zero modification of stable's
   database, workspace, or enrollment.
2. **Distinct computer identity**: Verify Canary enrolls with default display
   name `<hostname> (Canary)` so remote TeamHub and a shared Chrome extension
   clearly distinguish it from stable `<hostname>`.
3. **Reverse signature verification**: Confirm Canary rejects a `manifest.json`
   signed by `DESKTOP_UPDATE_KEY_PEM` (stable), and stable rejects a
   `manifest.json` signed by `DESKTOP_CANARY_UPDATE_KEY_PEM` (canary).
4. **macOS Keychain & credential isolation**: On macOS, verify signing in,
   enrolling, and quitting `Linger Canary` (`com.simplexai.linger.desktop.canary`)
   leaves stable `Linger` (`com.simplexai.linger.desktop.preview`) credentials,
   Keychain entries, and TCC permissions intact.
5. **Shared Chrome extension coexistence & self-healing recovery**: With the
   current shared Chrome extension installed, verify switching active sessions
   between Stable and Canary works cleanly, and quitting or restarting one app
   leaves the other app's browser automation recoverable without manual
   reinstallation.
6. **Canary self-update**: Install `0.2.4-canary.1`, publish `0.2.4-canary.2`
   to `https://canary.heylinger.com`, verify in-app update download/signature
   verification/restart succeeds, and confirm stable `Linger` receives no
   Canary update prompt.
