---
name: linger-release
description: Plan and execute a unified Linger release (desktop-vX.Y.Z), determine whether existing clients require a full Desktop Shell upgrade or take a 2+1 incremental hot-update, compute which 2+1 bundles rebuild, pick the next conflict-free patch version, and print exact release commands. Use before cutting any Linger release, when teammates ask how to upgrade or package main, or before updating docs/changelog/releases.json and pushing a release tag.
---

# Linger Release Decision & Execution

Run from the repository root (`simplexai-labs/linger`, with `pnpm install` completed). Always run the deterministic checker before recommending a release version or upgrade path—never guess from memory or commit titles alone.

## Quick Start

```bash
node .agents/skills/linger-release/scripts/check-release-plan.mjs
```

Useful flags:

- `--since <tag>`: override the baseline release tag (defaults to the newest stable `desktop-v*` / `app-v*` tag reachable from git or GitHub Releases).
- `--ref <git-ref>`: evaluate a specific commit or branch instead of `HEAD`.
- `--channel <stable|beta|canary>`: target update channel (`stable` inspects `releases/latest`; `beta`/`canary` inspect `channel-<channel>`, default `stable`).
- `--version <X.Y.Z>`: validate a proposed version against all already-released `desktop-v*`, `app-v*`, draft-release, and channel versions (fails fast on reuse or downgrade; does not treat pending `docs/changelog/releases.json` entries as already released).
- `--offline`: skip `gh` network queries and use local git tags + `docs/changelog/releases.json` only.
- `--json`: emit machine-readable JSON for automation.

## Unified Stable Release Architecture

Every public stable Linger release ships as **ONE unified `Latest` GitHub Release** (`desktop-v<X.Y.Z>` via `.github/workflows/desktop-release.yml`). Never publish standalone `app-v* [Pre-release]` releases for the `stable` channel.

Each unified `desktop-v<X.Y.Z>` release builds and publishes in parallel:

- **Full installers for new users & shell upgrades**: `Linger-<X.Y.Z>-macos-arm64.dmg`, `Linger-<X.Y.Z>-macos-arm64.app.tar.gz`, `Linger-<X.Y.Z>-windows-x64-setup.exe`, `Linger-<X.Y.Z>-windows-x64-portable.zip`, `Linger-<X.Y.Z>-linux-x64.tar.gz`, `manifest.json(.sig)`, `changelog.json`, and `SHA256SUMS.txt`.
- **2+1 incremental bundles for existing compatible clients**: changed `web-*.tar.zst`, `backend-*.tar.zst`, `node-native-deps-*.tar.zst`, `manifest-summary.json`, and signed Schema 3 `app-manifest.json(.sig)` (with embedded `shell.packages`).

Installed clients on `stable` read `releases/latest/download/app-manifest.json(.sig)` as their single decision source:

- If `shellVersion >= compat.minShellVersion`: the client automatically takes the lightweight 2+1 incremental hot-update and skips the full installer.
- If `shellVersion < compat.minShellVersion`: the client downloads the matching full shell package from `manifest.shell.packages` in one step.

## Decision Rules

### 1. Full Shell Upgrade (`minShellVersion = X.Y.Z`) vs 2+1 Hot-Update (inherited `minShellVersion`)

Both cases cut a unified `desktop-v<X.Y.Z>` tag. The checker determines whether `compat.minShellVersion` must bump to `<X.Y.Z>` (requiring existing clients to upgrade their Electron shell) or can inherit the previous `minShellVersion` (allowing existing clients to hot-update via 2+1 bundles):

`minShellVersion` **MUST** bump to `<X.Y.Z>` if **any** non-test, non-doc file changed since the previous `minShellVersion` touches the Electron shell, native packaging, bundled Computer Tools, bundled installer, or runtime base:

- `apps/desktop/src/**` (main process, window/tray, IPC, `setup.html`, `offline.html`, updaters)
- `apps/desktop/packaging/**` (macOS Swift helpers, NSIS installer, DMG, icons, entitlements)
- `apps/desktop/distribution/**` (PostgreSQL, LiveKit, voice tools, `localmodelsTool`, Node, Windows runtime pins)
- `apps/desktop/resources/**`
- `apps/desktop/package.json` or `apps/desktop/build.mjs`
- Desktop shell build/staging scripts: `apps/desktop/scripts/build-steps.mjs`, `build-shell-seed-manifest.mjs`, `stage-bundled-localmodels-kit.mjs`, `stage-computer-tools.mjs`, `diagnostics-upload-url.mjs`, `teamhub.sh`
- Bundled Computer Tools & pinned Node: `apps/computer/tools/**`, `apps/computer/assets/cursor-themes/**`, `apps/computer/local-daemon/cmd/linger-pi-launcher/**`, `apps/computer/scripts/bundle-computer-tools.mjs`, `patches/playwright-core@*`, `scripts/computer-tool-bundle.mjs`, `scripts/local-computer-node-distributions.mjs`, `scripts/prepare-local-computer-release.mjs`
- Bundled installer, `@linger/local-installation`, and offline source skeleton: `apps/linger-installer/**`, `packages/local-installation/**` (except `packages/local-installation/src/v2-esm-resolve.mjs`, which ships in `backend`), `scripts/prepare-source-archive.mjs`, and its `SOURCE_SKELETON_FILES` (excluding the `apps/teamhub/go.mod` directory marker)
- `.node-version` (updates the bundled Node runtime inside the Desktop Shell)

If **none** of the above changed (changes are limited to `apps/web`, `apps/teamhub`, `apps/node-services`, `apps/voice-runtime`, `apps/computer/local-daemon` outside `linger-pi-launcher`, `apps/teamhub-cli`, `packages/document-*` / `packages/knowledge-format` / `packages/service-kit`, `packages/local-installation/src/v2-esm-resolve.mjs`, `contracts/*`, `skills/builtin`, `pnpm-lock.yaml`, docs, or tests):

- `desktop-release.yml` automatically inherits the previous `minShellVersion` (`min_shell_version=auto`), rebuilds only changed 2+1 bundles (`web`, `backend`, `node-native-deps`), inherits unchanged bundle URLs from `releases/latest`, and publishes both the fresh full installers and changed `.tar.zst` bundles into `desktop-v<X.Y.Z>`.

**First unified baseline note**: If the current `releases/latest` does not carry `app-manifest.json` yet (for example, cutting over from `0.2.4`), the first unified `desktop-v<X.Y.Z>` run automatically builds all 3 baseline 2+1 bundles and sets `minShellVersion=<X.Y.Z>`.

### 2. Versioning Policy (Patch-First Global Monotonic SemVer)

Until the team explicitly cuts a milestone minor bump, every stable release (`desktop-vX.Y.Z`) increments the **patch** digit (`Z`) in a single globally monotonic sequence:

1. **Global strict monotonicity, zero version reuse**: Never reuse any previously shipped `X.Y.Z` (including historical `app-v*` tags). Reusing a version fails `changelog.mjs` (`duplicate version entry`) and breaks client `compareVersions(target, current) <= 0` checks.
2. **Automatic `min_shell_version` with manual override**: `desktop-release.yml` resolves `min_shell_version=auto` deterministically via `scripts/ci/unified-release-plan.mjs`. Dispatch `desktop-release.yml` manually only when you need to override `min_shell_version`, `rollback_safe=false`, `rollout_percent < 100`, or `urgent=true`.
3. **Never tag or publish QA builds**: Private test builds must use `workflow_dispatch` on `desktop-release.yml` with `publish=false` (Artifacts only, no GitHub Release, no Git tag, no 2+1 bundle publish).

### 3. Safety Checks Before Publishing

- **Database migrations**: If `apps/teamhub/migrations/**` changed, inspect the SQL. If any migration is irreversible (e.g. `DROP TABLE`, `DROP COLUMN`, destructive `ALTER`), trigger `desktop-release.yml` via `workflow_dispatch` with `publish=true` and `rollback_safe=false` so clients take a `pg_dump` backup before applying.
- **Changelog**: Stable releases require a matching bilingual (`zh` + `en`) entry at the top of `docs/changelog/releases.json` merged into `main` first:
  ```bash
  node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>
  ```
  Do not mention internal file paths, PR numbers, env vars, or hardcoded restart instructions in user-facing copy.
- **Legacy `0.2.4` transition switch (`--sync-channel-stable`)**: For the 1-2 releases during cutover from pre-unified `0.2.4` clients (which still polled `releases/download/channel-stable/app-manifest.json`), append `--sync-channel-stable` to `scripts/ci/desktop-release.sh publish`. It refreshes the temporary `channel-stable` prerelease pointer _after_ `desktop-v<X.Y.Z>` exits draft so legacy clients never see 404s. Delete `channel-stable` once legacy clients have upgraded.

## Execution Recipes

### Path A: Unified Stable Release (`desktop-vX.Y.Z`)

Standard push (`min_shell_version=auto`, `rollback_safe=true`, `rollout_percent=100`):

```bash
# 1. Add <X.Y.Z> to docs/changelog/releases.json, validate, and merge to main
node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>

# 2. Tag main and push (builds 3-OS full installers + 2+1 bundles in parallel, creates Draft Release)
git checkout main && git pull --ff-only origin main
git tag desktop-v<X.Y.Z>
git push origin desktop-v<X.Y.Z>

# 3. After Draft Release passes 3-OS smoke & upgrade verification, publish as latest
scripts/ci/desktop-release.sh publish desktop-v<X.Y.Z>
# Optional during legacy 0.2.4 cutover (1-2 releases):
# scripts/ci/desktop-release.sh publish desktop-v<X.Y.Z> --sync-channel-stable
```

Manual dispatch (when overriding `min_shell_version`, `rollback_safe=false`, `rollout_percent < 100`, or `urgent=true`):

```bash
gh workflow run desktop-release.yml --ref main \
  -f version=<X.Y.Z> \
  -f publish=true \
  -f min_shell_version=<auto|A.B.C> \
  -f rollback_safe=<true|false> \
  -f rollout_percent=<100|10> \
  -f urgent=<false|true>
```

### Path B: Prerelease 2+1 Channel Test (`beta` / `canary` Only)

`.github/workflows/app-release.yml` is strictly restricted to prerelease channels (`beta` and `canary`) via manual `workflow_dispatch`; stable versions are rejected:

```bash
gh workflow run app-release.yml --ref main \
  -f version=<X.Y.Z>-beta.1 \
  -f channel=beta \
  -f min_shell_version=<auto|A.B.C> \
  -f rollback_safe=<true|false> \
  -f rollout_percent=<100|10> \
  -f publish=<true|false>
```

### Path C: Private QA Test Build (No Release / No Tag)

```bash
gh workflow run desktop-release.yml --ref <branch-or-main> \
  -f version=<X.Y.Z>-test.1 \
  -f publish=false
```
