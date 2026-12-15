---
name: linger-release
description: Decide whether a Linger release requires a full Desktop Shell installer (desktop-vX.Y.Z) or a 2+1 incremental App Bundle update (app-vX.Y.Z), compute which bundles rebuild, pick the next conflict-free patch version, and print exact release commands. Use before cutting any Linger desktop or app release, when teammates ask how to upgrade or package main, or before updating docs/changelog/releases.json and pushing a release tag.
---

# Linger Release Decision & Execution

Run from the repository root (`simplexai-labs/linger`, with `pnpm install` completed). Always run the deterministic checker before recommending a release mode or version number—never guess from memory or commit titles alone.

## Quick Start

```bash
node .agents/skills/linger-release/scripts/check-release-plan.mjs
```

Useful flags:

- `--since <tag>`: override the baseline release tag (defaults to the newest stable `desktop-v*` / `app-v*` tag reachable from git or GitHub Releases).
- `--ref <git-ref>`: evaluate a specific commit or branch instead of `HEAD`.
- `--channel <stable|beta|canary>`: target update channel when inspecting `channel-<channel>` (default `stable`).
- `--version <X.Y.Z>`: validate a proposed version against all already-released `desktop-v*`, `app-v*`, draft-release, and channel versions (fails fast on reuse or downgrade; does not treat pending `docs/changelog/releases.json` entries as already released).
- `--offline`: skip `gh` network queries and use local git tags + `docs/changelog/releases.json` only.
- `--json`: emit machine-readable JSON for automation.

## Decision Rules

### 1. Full Desktop Shell (`desktop-vX.Y.Z`) vs 2+1 App Bundle (`app-vX.Y.Z`)

A release **MUST** ship as a full Desktop Shell installer (`desktop-vX.Y.Z`) if **any** non-test, non-doc file changed since the baseline release touches the Electron shell, native packaging, bundled Computer Tools, bundled installer, or runtime base:

- `apps/desktop/src/**` (main process, window/tray, IPC, `setup.html`, `offline.html`, updaters)
- `apps/desktop/packaging/**` (macOS Swift helpers, NSIS installer, DMG, icons, entitlements)
- `apps/desktop/distribution/**` (PostgreSQL, LiveKit, voice tools, `localmodelsTool`, Node, Windows runtime pins)
- `apps/desktop/resources/**`
- `apps/desktop/package.json` or `apps/desktop/build.mjs`
- Desktop shell build/staging scripts: `apps/desktop/scripts/build-steps.mjs`, `build-shell-seed-manifest.mjs`, `stage-bundled-localmodels-kit.mjs`, `stage-computer-tools.mjs`, `diagnostics-upload-url.mjs`, `setup-telemetry-url.mjs`, `teamhub.sh`
- Bundled Computer Tools & pinned Node: `apps/computer/tools/**`, `apps/computer/assets/cursor-themes/**`, `apps/computer/local-daemon/cmd/linger-pi-launcher/**`, `apps/computer/scripts/bundle-computer-tools.mjs`, `patches/playwright-core@*`, `scripts/computer-tool-bundle.mjs`, `scripts/local-computer-node-distributions.mjs`, `scripts/prepare-local-computer-release.mjs`
- Bundled installer, `@linger/local-installation`, and offline source skeleton: `apps/linger-installer/**`, `packages/local-installation/**` (except `packages/local-installation/src/v2-esm-resolve.mjs`, which ships in `backend`), `scripts/prepare-source-archive.mjs`, and its `SOURCE_SKELETON_FILES` (excluding the `apps/teamhub/go.mod` directory marker)
- `.node-version` (updates the bundled Node runtime inside the Desktop Shell)

If **none** of the above changed (changes are limited to `apps/web`, `apps/teamhub`, `apps/node-services`, `apps/voice-runtime`, `apps/computer/local-daemon` outside `linger-pi-launcher`, `apps/teamhub-cli`, `packages/document-*` / `packages/knowledge-format` / `packages/service-kit`, `packages/local-installation/src/v2-esm-resolve.mjs`, `contracts/*`, `skills/builtin`, `pnpm-lock.yaml`, docs, or tests):

- Use **2+1 incremental App Bundle (`app-vX.Y.Z`)**.
- Do **not** manually pick frontend vs backend tags. `.github/workflows/app-release.yml` calls `apps/desktop/scripts/compute-bundle-inputs.mjs` to rebuild only changed bundles (`web`, `backend`, `node-native-deps`) and inherit unchanged bundles by SHA-256.

**First-time `channel-stable` note**: If `channel-stable` does not exist yet on GitHub Releases (404), the first `app-v*` run builds all 3 bundles as the initial baseline. Users must already be on a V2-capable `desktop-v*` shell to receive `app-v*` updates.

### 2. Versioning Policy (Patch-First Global Monotonic SemVer)

Until the team explicitly cuts a milestone minor bump, **both** full Desktop Shell releases (`desktop-vX.Y.Z`) and 2+1 App Bundle releases (`app-vX.Y.Z`) increment the **patch** digit (`Z`).

Three hard invariants enforced by the codebase (`scripts/ci/changelog.mjs`, `apps/desktop/src/main/bundle-store.ts`, `apps/desktop/src/main/bundle-updater.ts`, `.github/workflows/app-release.yml`):

1. **Global strict monotonicity, zero version reuse**: Never use the same `X.Y.Z` for both `desktop-vX.Y.Z` and `app-vX.Y.Z`.
   - Example: `desktop-v0.2.2` → `app-v0.2.3` → `desktop-v0.2.4` → `app-v0.2.5`.
   - Reusing `0.2.3` fails `changelog.mjs` (`duplicate version entry`) and breaks client `compareVersions(target, current) <= 0` checks (`ensureSeeded()` and `BundleUpdater`).
2. **Explicit `min_shell_version` when crossing a newer shell**: When publishing an `app-vX.Y.Z` that relies on new IPC or shell features added in a newer `desktop-vA.B.C`, dispatch `app-release.yml` manually with `min_shell_version=A.B.C` and `publish=true`. Leaving `min_shell_version=auto` inherits the previous `channel-stable` manifest's `minShellVersion` once `channel-stable` exists.
3. **Never tag or publish test builds**: Pre-release QA builds must use `workflow_dispatch` with `publish=false` (Artifacts only, no GitHub Release, no Git tag, no official update channel).

### 3. Safety Checks Before Publishing

- **Database migrations**: If `apps/teamhub/migrations/**` changed, inspect the SQL. If any migration is irreversible (e.g. `DROP TABLE`, `DROP COLUMN`, destructive `ALTER`), trigger `app-release.yml` via `workflow_dispatch` with `rollback_safe=false` so clients take a `pg_dump` backup before applying.
- **Changelog**: Stable releases require a matching bilingual (`zh` + `en`) entry at the top of `docs/changelog/releases.json` merged into `main` first:
  ```bash
  node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>
  ```
  Do not mention internal file paths, PR numbers, env vars, or hardcoded restart instructions in user-facing copy.

## Execution Recipes

### Path A: Full Desktop Shell (`desktop-vX.Y.Z`)

```bash
# 1. Add <X.Y.Z> to docs/changelog/releases.json, validate, and merge to main
node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>

# 2. Tag main and push (creates a Draft Release after 3-OS build & smoke pass)
git checkout main && git pull --ff-only origin main
git tag desktop-v<X.Y.Z>
git push origin desktop-v<X.Y.Z>

# 3. After Draft Release smoke & upgrade verification pass, publish as latest
scripts/ci/desktop-release.sh publish desktop-v<X.Y.Z>
```

### Path B: 2+1 Incremental App Bundle (`app-vX.Y.Z`)

Standard push (when `min_shell_version=auto`, `rollback_safe=true`, `rollout_percent=100`):

```bash
# 1. Add <X.Y.Z> to docs/changelog/releases.json, validate, and merge to main
node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>

# 2. Tag main and push (updates app-v<X.Y.Z> + channel-stable prereleases; keeps releases/latest on desktop-v*)
git checkout main && git pull --ff-only origin main
git tag app-v<X.Y.Z>
git push origin app-v<X.Y.Z>
```

Manual dispatch (when setting `min_shell_version`, `rollback_safe=false`, `rollout_percent < 100`, `urgent=true`, or dry-run `publish=false`):

```bash
gh workflow run app-release.yml --ref main \
  -f version=<X.Y.Z> \
  -f channel=stable \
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
