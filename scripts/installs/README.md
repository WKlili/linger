# Install scripts

This directory holds only the entry scripts of the local model stack, plus this
README. Its release pipeline generates the scripts with pinned versions; source,
tests and release tools stay in their own repository, and the pipeline rewrites
only its scripts and its marked section below. After updating `stack.sh` and
`stack.ps1`, run `node scripts/sync-install-stack-pin.mjs --write` so
`scripts/install/install.sh` and `scripts/install/install.ps1` keep matching
release pins for standalone use outside a repository checkout (Desktop GitHub
Releases do not attach those scripts). To bump every pinned `localmodels`
manifest, launcher, installer hash, and verification doc to a published release
in one command, run `node scripts/bump-localmodels-pin.mjs --version <version>`
(use `--dry-run` to preview or `--check` to verify alignment).

## Your own API keys: `user.env`

The Linger app keeps the keys you supply in `user.env` in its instance
folder, `~/.simplexai/instances/desktop/user.env` (`LINGER_HOME` replaces
`~/.simplexai`). The installer creates the file with comments on first start;
starting the services never changes it after that (the app's setup page
saves the keys typed there into it), and upgrades and reinstalls keep it. It
must stay private to you (`chmod 600`); otherwise the app stops and says how
to fix it. Docker Compose and `pnpm dev` read these keys from the root `.env`
instead.

| Name                  | Turns on                                                     |
| --------------------- | ------------------------------------------------------------ |
| `COMPOSIO_API_KEY`    | Connected apps such as Gmail, GitHub and Slack               |
| `SONIOX_API_KEY`      | Recording, dictation and meeting transcripts (overrides app) |
| `XAI_API_KEY`         | Grok Live voice mode, without Soniox (overrides app)         |
| `OPENAI_LIVE_API_KEY` | GPT-Live 1.1 voice mode, without Soniox (overrides app)      |
| `TZ`                  | The services' time zone, for example `America/New_York`      |

Voice keys are normally saved in the app itself; a voice key written here
still works and takes precedence over the one saved in the app.

```sh
XAI_API_KEY=xai-...
SONIOX_API_KEY=...
```

Quit and reopen the Linger app after editing it: services whose configuration
changed restart. LiveKit runs whenever the app has voice tools for this
computer, with or without a voice key. Other names,
such as `LINGER_SECRET_SEED` or ports, are ignored with a warning, because the
installer manages them. Keys never appear in installer logs or the app's
diagnostics.

<!-- >>> llm-inference-lab: stack -->

## Local model stack: `stack.sh` / `stack.ps1`

`stack.sh` (Linux, macOS) and `stack.ps1` (Windows) run a pinned version of `localmodels stack`.
Both scripts hold only the version pin, no source: the first run downloads that version's
lightweight `localmodels` kit from `@simplexai/localmodels-<target>` and its paired shared Python
runtime from `@simplexai/localmodels-python-<target>` on npm, checks both archive SHA256s pinned in
the script and every file listed in `tool.json` and `runtime.json`, then caches them separately
(reusing the shared Python runtime across releases); later runs start offline and need no system Python.

```sh
scripts/installs/stack.sh --help
scripts/installs/stack.sh capabilities --json
scripts/installs/stack.sh plan --offline
scripts/installs/stack.sh apply "/path/to/plan.json" --approve CONFIRMATION_ID
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\installs\stack.ps1 --help
```

`--region auto|global|cn` before the command selects the registry (`-Region` in PowerShell).
The flag overrides `SIMPLEX_REGION`, which defaults to `auto`. Auto probes the first 256 KiB of
the pinned tarball from both registries in parallel with a five second deadline. It chooses the
faster success and defaults to global if both fail. A download error retries the other registry
once. A SHA256 mismatch is fatal. Only `SIMPLEX_REGION=cn|global` crosses into localmodels: an
explicit `--region cn|global` or `SIMPLEX_REGION=cn|global` is passed as-is, while an `auto` npm
race selects just this script's kit tarball and exports `SIMPLEX_REGION=auto`, so localmodels
probes npm, PyPI, and the model-hub data plane itself and owns its own
`$LOCALMODELS_STATE/region.json`. This script never sets `SIMPLEX_REGION_FILE`.
Redirects stay on HTTPS and are limited to five hops.

Other arguments pass unchanged to `localmodels stack`; with no arguments it shows the help. Where the CLI
hints say `python3 -m localmodels stack`, use `stack.sh` here. `apply` still needs the full
confirmation ID the plan prints; the scripts never plan or install on their own.

Environment variables:

- `LOCALMODELS_KIT_HOME`: kit cache directory, default `~/.cache/simplex-localmodels/kits` (on Windows `%LOCALAPPDATA%\simplex-localmodels\kits`).
- `SIMPLEX_NPM_REGISTRY`: replace both registry bases with a test registry or private mirror. Archive SHA256 and size pins still apply.
- `SIMPLEX_REGION`: `global` uses `registry.npmjs.org`; `cn` uses `registry.npmmirror.com`; `auto` probes both.
- `SIMPLEX_IMAGE_MIRROR`: used by the Simplex container installer for its cn image registry. It does not change localmodels kit downloads.
- `LOCALMODELS_KIT_BASE_URL`: legacy mirror layout serving the same pinned npm archives as `<target>.tgz` (with shared runtimes under `runtimes/<target>.tgz` unless `LOCALMODELS_RUNTIME_BASE_URL` overrides the runtime base URL).
- `LOCALMODELS_RUNTIME_BASE_URL`: optional mirror base URL for the pinned shared Python runtime archive `<target>.tgz`. Archive SHA256 and size pins still apply.

The Simplex installer does not go through `stack.sh`; it calls the same kind of localmodels kit
directly and by convention pins the same version as here.

Run the pinned script without cloning the repository:

```sh
# global
curl -fsSL https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.0/stack.sh | sh -s -- --region global --help
# cn
curl -fsSL https://releases.heylinger.com/cli/localmodels/0.2.0/stack.sh | sh -s -- --region cn --help
```

```powershell
irm https://cdn.jsdelivr.net/npm/@simplexai/localmodels@0.2.0/stack.ps1 -OutFile stack.ps1
powershell -ExecutionPolicy Bypass -File .\stack.ps1 -Region global --help
# cn script URL: https://releases.heylinger.com/cli/localmodels/0.2.0/stack.ps1
```

The cn script comes from the release CDN, where the release job uploads it and reads it back by
SHA256; it is byte-identical to the npm copy. npmmirror serves only tarballs of this package: its
`/files/` paths answer 403 because the package is not on cnpm's unpkg allowlist. With `--region cn`
the script then downloads the kit from npmmirror.

Source, templates and tests live in `localmodels/` and `scripts/installs/` of simplex-localmodels.
Each localmodels release publishes the platform kits and the platform-independent
`@simplexai/localmodels` package containing both scripts and `release.json`.
To adopt a release, manually copy its generated `stack.sh`, `stack.ps1` and this section into the
consumer repository, preserving the other install scripts and README sections. Keep the generated files unchanged.
The version pin only says which published CLI runs; platform and GPU support and real-device acceptance status are set by
simplex-localmodels's release notes and hardware compatibility documentation.

<!-- <<< llm-inference-lab: stack -->

## Download region: `SIMPLEX_REGION` and private `region.json` caches

Linger and `localmodels` keep **separate, single-writer** download-region caches
so neither can poison the other and `localmodels` can evolve its own probe,
TTL, proxy/network fingerprinting, and self-healing without changes to Linger:

- **Linger installer cache**: `<LINGER_HOME>/installer/region.json`
  (`schema: "linger.installer-region/v1"`), owned exclusively by Linger for
  npm, Node.js, Go, PostgreSQL, voice npm packages, kit tarballs, `KitUpdater`,
  and in-process hub search.
- **`localmodels` private cache**: `$LOCALMODELS_STATE/region.json`
  (`<LINGER_HOME>/runtime/localmodels/state/region.json`), owned exclusively by
  `simplex-localmodels` for model-hub, PyPI, and inference-engine downloads.
  Linger never writes, deletes, or passes `SIMPLEX_REGION_FILE` for it.

The region only orders the sources of a download: no source is ever dropped,
and the pinned SHA256, SHA512, or lockfile integrity still decides which bytes
are used.

The Linger installer resolves its region once per process, in this order:

1. `SIMPLEX_REGION`: `cn` or `global` forces that region; `auto` or unset
   does not. Any other value is an error. A forced value is not written to
   `region.json`.
2. `<LINGER_HOME>/installer/region.json` when it is still fresh (also accepting
   `schema: "simplex.region/v1"` on read). A `user` choice does not expire. A
   `probe` lasts 6 hours and a `fallback` lasts 1 hour. A
   leftover `env` record is ignored unless the process environment still forces
   that region. For upgraded homes, a legacy `method: "user"` preference in
   `<LINGER_HOME>/runtime/region.json` is still honored until auto-convergence
   clears it; non-`user` records in legacy `runtime/region.json` are ignored.
3. A probe: up to three rounds racing the first 1 MiB of the pinned pnpm
   tarball from `registry.npmjs.org` and `cdn.npmmirror.com` (4 seconds per
   round), stopping once one registry wins two rounds or leads clearly over a
   full window; `cn` when the China mirror wins. A probe that reaches neither
   uses `global` and is not saved.

```json
{
  "schema": "linger.installer-region/v1",
  "region": "cn",
  "resolved_at": "2026-11-18T08:00:00.000Z",
  "method": "probe"
}
```

`method` is `user`, `probe`, or `fallback`. Proxy URLs and credentials are
never written (Desktop diagnostics collect `<LINGER_HOME>/installer/*.json`,
and the installer keeps its own downloads off OS/env proxies). `user` is not replaced by a probe or
a fallback. When the preferred region fails to connect, times out, or downloads
slowly with substantial work left and a source in the other region proves faster
and finishes the download, `<LINGER_HOME>/installer/region.json` is rewritten
with that region and `fallback`. An HTTP status such as 404 does not rewrite it.
A later download starts from a fresh fallback unless `SIMPLEX_REGION` forces a
region or a `user` record is saved.

| Download                             | global first                          | cn first                                 |
| ------------------------------------ | ------------------------------------- | ---------------------------------------- |
| Node.js runtime (desktop app)        | `nodejs.org`                          | `cdn.npmmirror.com`                      |
| pnpm, npm and package installs       | `registry.npmjs.org`                  | `registry.npmmirror.com`                 |
| Go toolchain                         | `dl.google.com`                       | `mirrors.aliyun.com`                     |
| Go modules (`GOPROXY`, unless set)   | `proxy.golang.org`                    | `goproxy.cn`                             |
| localmodels kit                      | releases.heylinger.com (R2), then npm | `cdn.npmmirror.com` where it has the kit |
| Voice model packages (node-services) | `registry.npmjs.org`                  | `registry.npmmirror.com`                 |

A registry or `GOPROXY` the person configured still wins. Across the
`linger <-> localmodels` process boundary, only `SIMPLEX_REGION` crosses: an
explicit `SIMPLEX_REGION` env or a saved `method: "user"` preference is passed
as `SIMPLEX_REGION=cn|global`, and everything else passes `SIMPLEX_REGION=auto`.
Inherited `SIMPLEX_REGION_FILE` values are always stripped and never set, so
`localmodels` always uses its own `$LOCALMODELS_STATE/region.json`. On a cold
home, offline native installs run the npm probe in the background without
blocking startup (adopting the result before services start if ready, else
continuing with `global`).
