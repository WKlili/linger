#!/usr/bin/env bash
set -euo pipefail

# Builds the desktop release files for one target and publishes a release.
# The packaging scripts make the macOS DMG and the Windows installer on Linux
# (Docker images for the disk image and NSIS, rcodesign for signatures), so
# every target builds on a Linux x64 host. .github/workflows/desktop-release.yml
# calls this to publish releases in simplexai-labs/linger;
# docs/desktop-release.md describes it.
#
#   desktop-release.sh version <tag>              print tag=, version= and prerelease= lines
#   desktop-release.sh fetch-native <target>      put the pinned PostgreSQL and voice tools
#                                                 archives in LINGER_NATIVE_POSTGRES_DIR
#   desktop-release.sh compile <target>           node build.mjs for the target (Node, pnpm, Go)
#   desktop-release.sh package <target>           package.py for the target (Python, Docker)
#   desktop-release.sh fetch-kit <target>         put the pinned localmodels kit archive in
#                                                 LINGER_BUNDLED_LOCALMODELS_KIT_DIR (when set)
#   desktop-release.sh build <target>             fetch-native, fetch-kit, compile and package
#   desktop-release.sh manifest <dir> <version>   write the signed update manifest
#                                                 (manifest.json and .sig) into <dir>
#   desktop-release.sh checksums <dir> <version>  write <dir>/SHA256SUMS.txt
#   desktop-release.sh gitlab-upload <dir> <version>
#                                                 upload <dir>'s files to a GitLab generic
#                                                 package from a GitLab CI job (test builds only)
#   desktop-release.sh github-release <dir> <tag> <version>
#                                                 create or update the GitHub Release of <tag>
#                                                 in RELEASE_REPO with <dir>'s files (gh);
#                                                 stable releases are created as drafts
#   desktop-release.sh publish <tag> [--notes-file <file>] [--sync-channel-stable]
#                                                 attach release notes (auto-rendered from
#                                                 docs/changelog/releases.json when --notes-file
#                                                 is omitted), publish a stable draft release as
#                                                 latest, remove matching desktop-v<version>-rc.*
#                                                 prereleases, and optionally sync the legacy
#                                                 channel-stable pointer during the 0.2.4 cutover
#
# Inputs (environment):
#   DESKTOP_VERSION              release version, as printed by `version` (compile, package)
#   DESKTOP_REQUIRE_MACOS_SIGNING
#                                when `true`, fail macOS packaging instead of ad-hoc signing
#                                if Developer ID or notary credentials are missing
#   DESKTOP_REQUIRE_UPDATE_KEY   when `true`, fail `manifest` instead of warning if
#                                DESKTOP_UPDATE_KEY is unset
#   LINGER_NATIVE_POSTGRES_DIR   where build.mjs reads the bundled archives
#                                (~/.cache/linger-desktop)
#   LINGER_BUNDLED_LOCALMODELS_KIT_DIR
#                                optional directory holding the <target>.tgz localmodels kit
#                                archive matching distribution/<target>.json; when set, `build`
#                                downloads a missing archive from the pinned url or mirrors,
#                                verifies it and stages it as
#                                dist/installer/bundled-localmodels-kit.tgz, so first setup
#                                does not download the kit (desktop-release.yml sets it)
#   LINGER_NATIVE_DEPS_URL       folder serving those archives by file name; in a GitLab
#                                CI job it defaults to the project's linger-native-deps package
#   LINGER_DIAGNOSTICS_UPLOAD_URL
#                                hosted diagnostics receiver that build.mjs builds in (https);
#                                without it Send Diagnostics is hidden
#   RELEASE_OUT                  output root (.linger-runtime/desktop-release); release
#                                files go to $RELEASE_OUT/assets/
#   DESKTOP_PACKAGING_IMAGE_PREFIX
#                                optional container image prefix (such as
#                                ghcr.io/simplexai-labs/linger/desktop); when
#                                set, ensure_docker_image tries pulling
#                                <prefix>-<tag>:<dockerfile-sha256> before
#                                building locally
#   RCODESIGN                    rcodesign executable for macOS targets (PATH)
#   MACOS_DEVELOPER_ID_P12, MACOS_DEVELOPER_ID_PASSWORD_FILE
#                                Developer ID Application .p12 and a file with its
#                                password; without them the app is signed ad hoc
#   MACOS_NOTARY_KEY             App Store Connect API key JSON; notarizes and staples
#   DESKTOP_UPDATE_KEY           Ed25519 PEM file that signs the update manifest; without
#                                it the release has no manifest and offers no update
#   WINDOWS_SIGNING_P12, WINDOWS_SIGNING_PASSWORD_FILE
#                                Authenticode .p12 and a file with its password for
#                                the setup program (osslsigncode); unsigned without
#   CI_API_V4_URL, CI_PROJECT_ID, CI_JOB_TOKEN
#                                GitLab CI's own variables for gitlab-upload
#   DESKTOP_PACKAGE_NAME         generic package of the dry-run files (linger-desktop-dry-run)
#   RELEASE_REPO                 GitHub repository of the release (simplexai-labs/linger)
#   GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN
#                                the workflow's repository and commit, and the token gh
#                                publishes with

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
desktop="$repo_root/apps/desktop"
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$'
targets='darwin-arm64 darwin-x64 linux-x64 win32-x64'
package_name="${DESKTOP_PACKAGE_NAME:-linger-desktop-dry-run}"
default_release_repo=simplexai-labs/linger

die() {
  echo "desktop-release: $*" >&2
  exit 1
}

usage() {
  echo "Usage: $0 version <tag> | fetch-native|fetch-kit|compile|package|build <target>" \
    "| manifest|checksums <dir> <version> | github-release <dir> <tag> <version>" \
    "| publish <tag> [--notes-file <file>] [--sync-channel-stable] | gitlab-upload <dir> <version>" >&2
  exit 2
}

sha256_of() {
  # Hash stdin: sha256sum escapes a name holding a backslash (a Windows path)
  # by prefixing the line with one.
  if command -v sha256sum >/dev/null; then
    sha256sum <"$1" | cut -d' ' -f1
  else
    shasum -a 256 <"$1" | cut -d' ' -f1
  fi
}

check_target() {
  [[ " $targets " == *" ${1:-} "* ]] || die "needs one of: $targets"
}

release_flavor() {
  local raw="${LINGER_FLAVOR:-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  echo "${raw:-stable}"
}

flavor_field() {
  local field="$1" default_value="$2" flavor
  flavor="$(release_flavor)"
  [[ "$flavor" == "stable" ]] && { echo "$default_value"; return 0; }
  node --input-type=module - "$desktop" "$flavor" "$field" "$default_value" <<'NODE' || die "could not resolve $field for LINGER_FLAVOR=$flavor"
import path from "node:path";
import { pathToFileURL } from "node:url";
const [desktopDir, flavorName, fieldPath, fallback] = process.argv.slice(2);
const { resolveBuildFlavor } = await import(
  pathToFileURL(path.join(desktopDir, "scripts/flavor.mjs")).href
);
let value = resolveBuildFlavor(desktopDir, flavorName, {}).overrides;
for (const part of fieldPath.split(".")) {
  value = value && typeof value === "object" ? value[part] : undefined;
}
console.log(typeof value === "string" && value ? value : fallback);
NODE
}

flavor_artifact_prefix() {
  flavor_field "release.artifactPrefix" "Linger"
}

flavor_display_name() {
  flavor_field "displayName" "Linger"
}

release_version() {
  [[ "${DESKTOP_VERSION:-}" =~ $version_pattern ]] ||
    die "set DESKTOP_VERSION to the release version (see: $0 version <tag>)"
  echo "$DESKTOP_VERSION"
}

# Tags are desktop-v<semver>, beside cli-v<semver> and app-v<semver>.
# A bare version (a manual run) gets the desktop-v<version> tag.
cmd_version() {
  local input="${1:-}" version
  [[ -n "$input" ]] || die "version needs a tag such as desktop-v0.16.36"
  version="${input#desktop-v}"
  if [[ "$version" == "$input" && "$input" =~ ^[A-Za-z][A-Za-z0-9._-]*-v ]]; then
    die "$input is not a desktop tag; use desktop-v<version>"
  fi
  [[ "$version" =~ $version_pattern ]] || die "$input does not hold a version like 0.16.36 or 0.16.36-rc.1"
  echo "tag=desktop-v${version}"
  echo "version=$version"
  if [[ "$version" == *-* ]]; then
    echo "prerelease=true"
  else
    echo "prerelease=false"
  fi
}

native_dir() {
  echo "${LINGER_NATIVE_POSTGRES_DIR:-$HOME/.cache/linger-desktop}"
}

# build.mjs bundles every PostgreSQL and voice tools archive that
# distribution/<target>.json pins by `file`; a download is checked against the
# pinned size and sha256 before it is kept.
cmd_fetch_native() {
  local target="${1:-}" dir base name sha bytes path part pins header=()
  check_target "$target"
  dir="$(native_dir)"
  base="${LINGER_NATIVE_DEPS_URL:-}"
  if [[ -z "$base" && -n "${CI_API_V4_URL:-}" && -n "${CI_PROJECT_ID:-}" ]]; then
    base="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/linger-native-deps/1"
  fi
  if [[ -n "${CI_JOB_TOKEN:-}" && -n "${CI_API_V4_URL:-}" && "$base" == "$CI_API_V4_URL"/* ]]; then
    header=(--header "JOB-TOKEN: $CI_JOB_TOKEN")
  fi
  pins="$(node -e '
    const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const s of [...d.nativeSources, ...(d.voiceTools ?? []), ...(d.searchTools ?? [])])
      if (s.file) console.log(require("path").basename(s.file), s.sha256, s.bytes);
  ' "$desktop/distribution/$target.json")"
  mkdir -p "$dir"
  while read -r name sha bytes; do
    [[ -n "$name" ]] || continue
    path="$dir/$name"
    if [[ -f "$path" && "$(wc -c <"$path" | tr -d ' ')" == "$bytes" && "$(sha256_of "$path")" == "$sha" ]]; then
      echo "desktop-release: $name is cached"
      continue
    fi
    [[ -n "$base" ]] ||
      die "$name is not in $dir; set LINGER_NATIVE_DEPS_URL to the folder that serves it (docs/desktop-release.md)"
    part="$path.part.$$"
    echo "desktop-release: downloading $name"
    # The folder's address stays out of the log, which a public repository shows to anyone.
    # ${header[@]+"${header[@]}"} keeps an empty header from reading as unbound under
    # set -u on macOS's stock bash 3.2, which a contributor's machine runs.
    curl -fsSL --retry 3 ${header[@]+"${header[@]}"} -o "$part" "${base%/}/$name" 2>/dev/null ||
      { rm -f "$part"; die "cannot download $name from LINGER_NATIVE_DEPS_URL (upload it there; see docs/desktop-release.md)"; }
    if [[ "$(wc -c <"$part" | tr -d ' ')" != "$bytes" || "$(sha256_of "$part")" != "$sha" ]]; then
      rm -f "$part"
      die "$name from LINGER_NATIVE_DEPS_URL does not match distribution/$target.json"
    fi
    mv "$part" "$path"
  done <<<"$pins"
}

# package.json carries the version into the app; the commit keeps its own.
saved_package_json=""
restore_package_json() {
  if [[ -n "$saved_package_json" ]]; then
    mv "$saved_package_json" "$desktop/package.json"
    saved_package_json=""
  fi
}
set_package_version() {
  if [[ -z "$saved_package_json" ]]; then
    saved_package_json="$(mktemp)"
    cp "$desktop/package.json" "$saved_package_json"
    trap restore_package_json EXIT
  fi
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    pkg.version = process.argv[2];
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  ' "$desktop/package.json" "$1"
}

out_dir() {
  echo "${RELEASE_OUT:-$repo_root/.linger-runtime/desktop-release}"
}

bundled_localmodels_kit_pin() {
  local target="$1"
  local dist_file="$desktop/distribution/$target.json"
  [[ -f "$dist_file" ]] || die "missing distribution metadata: $dist_file"
  node -e '
    const fs = require("fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const t = d && d.localmodelsTool;
    if (!t || typeof t.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(t.sha256) || !Number.isSafeInteger(t.bytes) || t.bytes <= 0) {
      process.stderr.write("invalid localmodelsTool pin in " + process.argv[1] + "\n");
      process.exit(1);
    }
    console.log(t.sha256, t.bytes);
  ' "$dist_file"
}

verify_bundled_localmodels_kit_pin_match() {
  local target="$1" file="$2" pin expected_sha expected_bytes actual_bytes actual_sha
  pin="$(bundled_localmodels_kit_pin "$target")"
  read -r expected_sha expected_bytes <<<"$pin"
  if [[ -L "$file" || ! -f "$file" ]]; then
    die "bundled localmodels kit must be a regular non-symlink file: $file"
  fi
  actual_bytes="$(wc -c <"$file" | tr -d ' ')"
  if [[ "$actual_bytes" != "$expected_bytes" ]]; then
    die "bundled localmodels kit $file size mismatch for $target: expected $expected_bytes bytes, got $actual_bytes"
  fi
  actual_sha="$(sha256_of "$file")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "bundled localmodels kit $file sha256 mismatch for $target: expected $expected_sha, got $actual_sha"
  fi
}

bundled_localmodels_runtime_pin() {
  local target="$1"
  local dist_file="$desktop/distribution/$target.json"
  [[ -f "$dist_file" ]] || die "missing distribution metadata: $dist_file"
  node -e '
    const fs = require("fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const rt = d && d.localmodelsTool && d.localmodelsTool.pythonRuntime;
    if (rt === undefined) process.exit(0);
    if (!rt || typeof rt !== "object" || typeof rt.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(rt.sha256) || !Number.isSafeInteger(rt.bytes) || rt.bytes <= 0) {
      process.stderr.write("invalid localmodelsTool.pythonRuntime pin in " + process.argv[1] + "\n");
      process.exit(1);
    }
    console.log(rt.sha256, rt.bytes);
  ' "$dist_file"
}

verify_bundled_localmodels_runtime_pin_match() {
  local target="$1" file="$2" pin expected_sha expected_bytes actual_bytes actual_sha
  pin="$(bundled_localmodels_runtime_pin "$target")"
  [[ -n "$pin" ]] || return 0
  read -r expected_sha expected_bytes <<<"$pin"
  if [[ -L "$file" || ! -f "$file" ]]; then
    die "bundled localmodels Python runtime must be a regular non-symlink file: $file"
  fi
  actual_bytes="$(wc -c <"$file" | tr -d ' ')"
  if [[ "$actual_bytes" != "$expected_bytes" ]]; then
    die "bundled localmodels Python runtime $file size mismatch for $target: expected $expected_bytes bytes, got $actual_bytes"
  fi
  actual_sha="$(sha256_of "$file")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "bundled localmodels Python runtime $file sha256 mismatch for $target: expected $expected_sha, got $actual_sha"
  fi
}

verify_bundled_localmodels_kit_contents() {
  local file="$1"
  node "$repo_root/scripts/ci/check-localmodels-kit-downloads.mjs" "$file"
}

verify_bundled_localmodels_kit_file() {
  local target="$1" file="$2"
  verify_bundled_localmodels_kit_pin_match "$target" "$file"
  verify_bundled_localmodels_kit_contents "$file" || exit 1
}

verify_bundled_localmodels_kit() {
  local target="$1" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit rt_pin rt_file
  [[ -n "${kit_dir//[[:space:]]/}" ]] || return 0
  kit="${kit_dir%/}/$target.tgz"
  verify_bundled_localmodels_kit_file "$target" "$kit"
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  if [[ -n "$rt_pin" ]]; then
    rt_file="${kit_dir%/}/runtimes/$target.tgz"
    verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file"
  fi
}

# Downloads the pinned kit (and optional shared Python runtime for npm-package-v2)
# into LINGER_BUNDLED_LOCALMODELS_KIT_DIR when it is set and the archive is not
# already there, trying the url and then each mirror; a kit must match the pin
# and use public HTTPS artifact download hosts.
cmd_fetch_kit() {
  local target="${1:-}" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit part url urls rt_pin rt_file rt_urls
  check_target "$target"
  [[ -n "${kit_dir//[[:space:]]/}" ]] || return 0
  kit="${kit_dir%/}/$target.tgz"
  if [[ -f "$kit" && ! -L "$kit" ]] && (verify_bundled_localmodels_kit_pin_match "$target" "$kit") 2>/dev/null; then
    verify_bundled_localmodels_kit_contents "$kit" || return 1
    echo "desktop-release: localmodels kit for $target is cached"
  else
    urls="$(node -e '
      const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).localmodelsTool ?? {};
      for (const u of [t.url, ...(t.mirrors ?? [])]) if (typeof u === "string" && u.startsWith("https://")) console.log(u);
    ' "$desktop/distribution/$target.json")"
    [[ -n "$urls" ]] || die "distribution/$target.json pins no https url for localmodelsTool"
    mkdir -p "${kit_dir%/}"
    rm -f "$kit"
    part="$kit.part.$$"
    local fetched=false
    while read -r url; do
      [[ -n "$url" ]] || continue
      echo "desktop-release: downloading localmodels kit for $target from $url"
      if curl -fsSL --retry 3 -o "$part" "$url" && (verify_bundled_localmodels_kit_pin_match "$target" "$part"); then
        if ! verify_bundled_localmodels_kit_contents "$part"; then
          rm -f "$part"
          return 1
        fi
        mv "$part" "$kit"
        fetched=true
        break
      fi
      rm -f "$part"
    done <<<"$urls"
    [[ "$fetched" == "true" ]] || die "cannot download a localmodels kit matching distribution/$target.json"
  fi
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  [[ -n "$rt_pin" ]] || return 0
  rt_file="${kit_dir%/}/runtimes/$target.tgz"
  if [[ -f "$rt_file" && ! -L "$rt_file" ]] && (verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file") 2>/dev/null; then
    echo "desktop-release: localmodels Python runtime for $target is cached"
    return 0
  fi
  rt_urls="$(node -e '
    const rt = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).localmodelsTool?.pythonRuntime ?? {};
    for (const u of [rt.url, ...(rt.mirrors ?? [])]) if (typeof u === "string" && u.startsWith("https://")) console.log(u);
  ' "$desktop/distribution/$target.json")"
  [[ -n "$rt_urls" ]] || die "distribution/$target.json pins no https url for localmodelsTool.pythonRuntime"
  mkdir -p "${kit_dir%/}/runtimes"
  rm -f "$rt_file"
  part="$rt_file.part.$$"
  while read -r url; do
    [[ -n "$url" ]] || continue
    echo "desktop-release: downloading localmodels Python runtime for $target from $url"
    if curl -fsSL --retry 3 -o "$part" "$url" && (verify_bundled_localmodels_runtime_pin_match "$target" "$part"); then
      mv "$part" "$rt_file"
      return 0
    fi
    rm -f "$part"
  done <<<"$rt_urls"
  die "cannot download a localmodels Python runtime matching distribution/$target.json"
}

stage_bundled_localmodels_kit() {
  local target="$1" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit staged rt_pin rt_file rt_staged
  staged="$desktop/dist/installer/bundled-localmodels-kit.tgz"
  rt_staged="$desktop/dist/installer/bundled-localmodels-runtime.tgz"
  if [[ -z "${kit_dir//[[:space:]]/}" ]]; then
    rm -f "$staged" "$rt_staged"
    return 0
  fi
  kit="${kit_dir%/}/$target.tgz"
  verify_bundled_localmodels_kit_file "$target" "$kit"
  if [[ ! -f "$staged" || -L "$staged" ]]; then
    rm -f "$staged"
    mkdir -p "$desktop/dist/installer"
    cp "$kit" "$staged"
  fi
  verify_bundled_localmodels_kit_file "$target" "$staged"
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  if [[ -z "$rt_pin" ]]; then
    rm -f "$rt_staged"
    return 0
  fi
  rt_file="${kit_dir%/}/runtimes/$target.tgz"
  verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file"
  if [[ ! -f "$rt_staged" || -L "$rt_staged" ]]; then
    rm -f "$rt_staged"
    mkdir -p "$desktop/dist/installer"
    cp "$rt_file" "$rt_staged"
  fi
  verify_bundled_localmodels_runtime_pin_match "$target" "$rt_staged"
}

cmd_compile() {
  local target="${1:-}" version out commit shipped_source full_source
  check_target "$target"
  version="$(release_version)"
  verify_bundled_localmodels_kit "$target"
  out="$(out_dir)"
  commit="$(git -C "$repo_root" rev-parse --verify "HEAD^{commit}")"
  rm -rf "$out/source"
  mkdir -p "$out/source/shipped" "$out/source/full"
  node "$repo_root/scripts/prepare-source-archive.mjs" --ref "$commit" --mode minimal --output "$out/source/shipped"
  node "$repo_root/scripts/prepare-source-archive.mjs" --ref "$commit" --mode full --output "$out/source/full"
  shipped_source="$(find "$out/source/shipped" -maxdepth 1 -name '*.tar.gz' | head -1)"
  [[ -n "$shipped_source" ]] || die "prepare-source-archive.mjs wrote no shipped archive"
  full_source="$(find "$out/source/full" -maxdepth 1 -name '*.tar.gz' | head -1)"
  [[ -n "$full_source" ]] || die "prepare-source-archive.mjs wrote no full archive"
  set_package_version "$version"
  (
    cd "$desktop"
    rm -rf dist
    LINGER_NATIVE_POSTGRES_DIR="$(native_dir)" \
      LINGER_BUNDLED_LOCALMODELS_KIT_DIR="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" \
      LINGER_SOURCE_ARCHIVE_FILE="$shipped_source" \
      LINGER_BUILD_SOURCE_ARCHIVE_FILE="$full_source" \
      LINGER_DESKTOP_DAEMON_TARGETS="$target" \
      LINGER_FLAVOR="${LINGER_FLAVOR:-}" \
      DESKTOP_UPDATE_FEED_URL="${DESKTOP_UPDATE_FEED_URL:-}" \
      DESKTOP_UPDATE_PUBLIC_KEY_PEM="${DESKTOP_UPDATE_PUBLIC_KEY_PEM:-}" \
      DESKTOP_REQUIRE_UPDATE_PUBLIC_KEY="${DESKTOP_REQUIRE_UPDATE_PUBLIC_KEY:-}" \
      node build.mjs
  )
  stage_bundled_localmodels_kit "$target"
}

ensure_docker_image() {
  local tag="$1" dir="$2" sha current remote
  sha="$(sha256_of "$dir/Dockerfile")"
  current="$(docker image inspect --format '{{index .Config.Labels "linger.dockerfile.sha256"}}' "$tag" 2>/dev/null || true)"
  if [[ "$current" == "$sha" ]]; then
    echo "desktop-release: reusing cached Docker image $tag"
    return 0
  fi
  if [[ -n "${DESKTOP_PACKAGING_IMAGE_PREFIX:-}" ]]; then
    remote="${DESKTOP_PACKAGING_IMAGE_PREFIX%/}-${tag}:${sha}"
    echo "desktop-release: pulling prebuilt Docker image $remote"
    if docker pull "$remote" && docker tag "$remote" "$tag"; then
      echo "desktop-release: using prebuilt Docker image $remote as $tag"
      return 0
    fi
    echo "desktop-release: prebuilt image $remote unavailable; building $tag locally" >&2
  fi
  echo "desktop-release: building Docker image $tag from $dir/Dockerfile"
  docker build --label "linger.dockerfile.sha256=$sha" -t "$tag" "$dir"
}

package_darwin() {
  local arch="$1" version="$2" pkg="$3" assets="$4" prefix args=()
  prefix="$(flavor_artifact_prefix)"
  if [[ "${DESKTOP_REQUIRE_MACOS_SIGNING:-}" == true ]]; then
    [[ -n "${MACOS_DEVELOPER_ID_P12:-}" && -n "${MACOS_DEVELOPER_ID_PASSWORD_FILE:-}" && -n "${MACOS_NOTARY_KEY:-}" ]] ||
      die "MACOS_DEVELOPER_ID_P12, MACOS_DEVELOPER_ID_PASSWORD_FILE, and MACOS_NOTARY_KEY are required when DESKTOP_REQUIRE_MACOS_SIGNING=true (docs/desktop-release.md)"
  fi
  ensure_docker_image dmgtool "$desktop/packaging/mac"
  args+=(--arch "$arch" --rcodesign "${RCODESIGN:-rcodesign}" --out "$pkg")
  if [[ -n "${MACOS_DEVELOPER_ID_P12:-}" ]]; then
    args+=(--developer-id "$MACOS_DEVELOPER_ID_P12" --developer-id-password "${MACOS_DEVELOPER_ID_PASSWORD_FILE:?MACOS_DEVELOPER_ID_PASSWORD_FILE is required with MACOS_DEVELOPER_ID_P12}")
    [[ -n "${MACOS_NOTARY_KEY:-}" ]] && args+=(--notary-key "$MACOS_NOTARY_KEY")
  else
    echo "desktop-release: no Developer ID; the app gets an ad-hoc signature" >&2
  fi
  args+=(--update-archive)
  (cd "$desktop" && python3 packaging/mac/package.py "${args[@]}")
  mv "$pkg/${prefix}-$version-$arch.dmg" "$assets/${prefix}-$version-macos-$arch.dmg"
  # The installed app replaces itself with this archive (updater.ts).
  mv "$pkg/${prefix}-$version-$arch.app.tar.gz" "$assets/${prefix}-$version-macos-$arch.app.tar.gz"
}

package_linux() {
  local version="$1" pkg="$2" assets="$3" prefix
  prefix="$(flavor_artifact_prefix)"
  (cd "$desktop" && python3 packaging/linux/package.py --out "$pkg")
  mv "$pkg/${prefix}-$version-linux-x64.tar.gz" "$assets/"
}

package_windows() {
  local version="$1" pkg="$2" assets="$3" prefix display_name setup
  prefix="$(flavor_artifact_prefix)"
  display_name="$(flavor_display_name)"
  ensure_docker_image wintool "$desktop/packaging/win"
  (cd "$desktop" && python3 packaging/win/package.py --out "$pkg")
  setup="$pkg/${prefix}-$version-x64-setup.exe"
  if [[ -n "${WINDOWS_SIGNING_P12:-}" ]]; then
    command -v osslsigncode >/dev/null || die "WINDOWS_SIGNING_P12 is set but osslsigncode is not installed"
    osslsigncode sign -pkcs12 "$WINDOWS_SIGNING_P12" \
      -readpass "${WINDOWS_SIGNING_PASSWORD_FILE:?WINDOWS_SIGNING_PASSWORD_FILE is required with WINDOWS_SIGNING_P12}" \
      -n "$display_name" -h sha256 -ts http://timestamp.digicert.com \
      -in "$setup" -out "$setup.signed"
    mv "$setup.signed" "$setup"
  else
    echo "desktop-release: no Authenticode certificate; the setup program is unsigned" >&2
  fi
  mv "$setup" "$assets/${prefix}-$version-windows-x64-setup.exe"
  mv "$pkg/${prefix}-$version-x64.zip" "$assets/${prefix}-$version-windows-x64-portable.zip"
}

cmd_package() {
  local target="${1:-}" version out pkg assets
  check_target "$target"
  version="$(release_version)"
  [[ -d "$desktop/dist/installer" ]] || die "run '$0 compile $target' first"
  out="$(out_dir)"
  pkg="$out/package-$target"
  assets="$out/assets"
  rm -rf "$pkg"
  mkdir -p "$assets"
  set_package_version "$version"
  case "$target" in
    darwin-arm64 | darwin-x64) package_darwin "${target#darwin-}" "$version" "$pkg" "$assets" ;;
    linux-x64) package_linux "$version" "$pkg" "$assets" ;;
    win32-x64) package_windows "$version" "$pkg" "$assets" ;;
  esac
  rm -rf "$pkg"
  ls -l "$assets"
}

cmd_build() {
  local target="${1:-}"
  check_target "$target"
  cmd_fetch_kit "$@"
  verify_bundled_localmodels_kit "$target"
  cmd_fetch_native "$@"
  cmd_compile "$@"
  cmd_package "$@"
}

# The package each platform's installed app updates from, keyed like
# packageFor and archivePackageFor in apps/desktop/src/main/update-manifest.ts.
# win32-x64 stays pointed at setup.exe for backward compatibility with older
# installed Windows clients; win32-x64-archive points at the portable zip when
# present so newer Windows clients extract and pre-stage in the background.
# Linux and the portable Windows folder only link to the release.
update_packages='darwin-arm64:macos-arm64.app.tar.gz darwin-x64:macos-x64.app.tar.gz linux-x64:linux-x64.tar.gz win32-x64:windows-x64-setup.exe'
optional_update_packages='win32-x64-archive:windows-x64-portable.zip'
required_installers='macos-arm64.dmg macos-x64.dmg linux-x64.tar.gz windows-x64-setup.exe'

# manifest.json lists every platform's package with its size and sha256, and
# manifest.json.sig is its Ed25519 signature, made with DESKTOP_UPDATE_KEY.
# Installed apps read both from the latest release and download the package
# from the release of the version it names. Without the key the release goes
# out without them, and no installed app is offered it.
cmd_manifest() {
  local dir="${1:-}" version="${2:-}" flavor prefix entry target suffix packages=()
  [[ -d "$dir" ]] || die "manifest needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "manifest needs the release version"
  flavor="$(release_flavor)"
  prefix="$(flavor_artifact_prefix)"
  rm -f "$dir/manifest.json" "$dir/manifest.json.sig"
  if [[ -z "${DESKTOP_UPDATE_KEY:-}" ]]; then
    if [[ "${DESKTOP_REQUIRE_UPDATE_KEY:-}" == true ]]; then
      die "DESKTOP_UPDATE_KEY_PEM is required when DESKTOP_REQUIRE_UPDATE_KEY=true (docs/desktop-release.md)"
    fi
    echo "::warning::DESKTOP_UPDATE_KEY_PEM is not set: this release has no update manifest, so installed apps will not update to $version (docs/desktop-release.md)."
    return 0
  fi
  [[ -f "$DESKTOP_UPDATE_KEY" ]] || die "DESKTOP_UPDATE_KEY names no file"
  for entry in $update_packages; do
    target="${entry%%:*}"
    suffix="${entry#*:}"
    [[ -f "$dir/${prefix}-$version-$suffix" ]] || die "$dir has no ${prefix}-$version-$suffix"
    packages+=("$target" "${prefix}-$version-$suffix")
  done
  for entry in $optional_update_packages; do
    target="${entry%%:*}"
    suffix="${entry#*:}"
    if [[ -f "$dir/${prefix}-$version-$suffix" ]]; then
      packages+=("$target" "${prefix}-$version-$suffix")
    fi
  done
  # The key file is read only here; stable builds verify against UPDATE_PUBLIC_KEY
  # in update-manifest.ts, while non-stable flavors refuse the stable key and
  # verify against DESKTOP_UPDATE_PUBLIC_KEY_PEM when supplied.
  node - "$flavor" "$dir" "$version" "$DESKTOP_UPDATE_KEY" "$desktop/src/main/update-manifest.ts" "${packages[@]}" <<'NODE' ||
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const [flavor, dir, version, keyFile, source, ...pairs] = process.argv.slice(2);
async function sha256Stream(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}
(async () => {
  const packages = {};
  for (let i = 0; i < pairs.length; i += 2) {
    const filePath = path.join(dir, pairs[i + 1]);
    packages[pairs[i]] = {
      file: pairs[i + 1],
      sha256: await sha256Stream(filePath),
      size: fs.statSync(filePath).size,
    };
  }
  const manifest = Buffer.from(
    JSON.stringify({ schema: 2, version, packages }, null, 2) + "\n",
  );
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
  if (key.asymmetricKeyType !== "ed25519") {
    console.error(`desktop-release: DESKTOP_UPDATE_KEY must be an Ed25519 private key (got ${key.asymmetricKeyType || "unknown"})`);
    process.exit(1);
  }
  const signature = crypto.sign(null, manifest, key);
  const builtIn = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
    fs.readFileSync(source, "utf8"),
  );
  if (flavor === "stable") {
    if (!builtIn || !crypto.verify(null, manifest, crypto.createPublicKey(builtIn[0]), signature)) {
      console.error("desktop-release: DESKTOP_UPDATE_KEY is not the key of UPDATE_PUBLIC_KEY in update-manifest.ts; installed apps would refuse this manifest");
      process.exit(1);
    }
  } else {
    const derivedPublic = crypto.createPublicKey(key);
    const derivedPem = derivedPublic.export({ type: "spki", format: "pem" }).toString().trim();
    if (builtIn) {
      const stablePem = crypto.createPublicKey(builtIn[0]).export({ type: "spki", format: "pem" }).toString().trim();
      if (derivedPem === stablePem) {
        console.error(`desktop-release: flavor "${flavor}" cannot sign manifests with the stable UPDATE_PUBLIC_KEY`);
        process.exit(1);
      }
    }
    const expectedPem = (process.env.DESKTOP_UPDATE_PUBLIC_KEY_PEM || "").trim();
    if (expectedPem) {
      if (!crypto.verify(null, manifest, crypto.createPublicKey(expectedPem), signature)) {
        console.error(`desktop-release: DESKTOP_UPDATE_KEY does not match DESKTOP_UPDATE_PUBLIC_KEY_PEM embedded in the ${flavor} build`);
        process.exit(1);
      }
    }
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), manifest);
  fs.writeFileSync(path.join(dir, "manifest.json.sig"), signature.toString("base64") + "\n");
  console.log(`desktop-release: signed manifest.json for ${version}: ${Object.keys(packages).sort().join(", ")}`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
NODE
    die "could not write the update manifest"
}

# Every release ships the three installers; SHA256SUMS.txt covers each file
# of the version, extra ones such as the portable zip and the app archive,
# 2+1 incremental .tar.zst bundles, and the update manifests, signatures,
# summary, and changelog when present.
cmd_checksums() {
  local dir="${1:-}" version="${2:-}" prefix required file files=()
  [[ -d "$dir" ]] || die "checksums needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "checksums needs the release version"
  prefix="$(flavor_artifact_prefix)"
  for required in $required_installers; do
    [[ -f "$dir/${prefix}-$version-$required" ]] || die "$dir has no ${prefix}-$version-$required"
  done
  while IFS= read -r file; do
    files+=("$(basename "$file")")
  done < <(find "$dir" -maxdepth 1 -type f \( -name "${prefix}-$version-*" -o -name manifest.json -o -name manifest.json.sig -o -name app-manifest.json -o -name app-manifest.json.sig -o -name manifest-summary.json -o -name changelog.json -o -name '*.tar.zst' \) | LC_ALL=C sort)
  : >"$dir/SHA256SUMS.txt.part"
  for file in "${files[@]}"; do
    printf '%s  %s\n' "$(sha256_of "$dir/$file")" "$file" >>"$dir/SHA256SUMS.txt.part"
  done
  mv "$dir/SHA256SUMS.txt.part" "$dir/SHA256SUMS.txt"
  cat "$dir/SHA256SUMS.txt"
}

gitlab_env() {
  local name
  for name in CI_API_V4_URL CI_PROJECT_ID CI_JOB_TOKEN; do
    [[ -n "${!name:-}" ]] || die "$name is not set; gitlab-upload runs in GitLab CI"
  done
}

package_url() {
  echo "$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/$package_name/$1"
}

# Uploading a file name again adds a newer copy that the same URL then serves,
# so a retried job replaces what it published before.
cmd_gitlab_upload() {
  local dir="${1:-}" version="${2:-}" file
  [[ -d "$dir" ]] || die "gitlab-upload needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "gitlab-upload needs the release version"
  gitlab_env
  for file in "$dir"/*; do
    [[ -f "$file" ]] || continue
    echo "desktop-release: uploading $(basename "$file")"
    curl -fsS --retry 3 --header "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "$file" \
      "$(package_url "$version/$(basename "$file")")" >/dev/null
  done
}

# RELEASE_REPO defaults to the public simplexai-labs/linger. In that
# repository the workflow's own GITHUB_TOKEN publishes; from any other one,
# GH_TOKEN must be LINGER_RELEASE_TOKEN with contents write
# access there. A tag must point at a commit of the repository holding it, so
# only a release in the workflow's own repository is tied to GITHUB_SHA; in
# another one gh creates the tag at that repository's default branch.
cmd_github_release() {
  local dir="${1:-}" tag="${2:-}" version="${3:-}" repo notes flags=()
  [[ "$(release_flavor)" == "stable" ]] ||
    die "github-release is only for stable releases; publish $(release_flavor) builds through scripts/ci/canary-r2-publish.mjs"
  [[ -d "$dir" && "$tag" == "desktop-v$version" && "$version" =~ $version_pattern ]] ||
    die "github-release needs the folder of release files, a desktop-v<version> tag and its version"
  [[ -f "$dir/SHA256SUMS.txt" ]] || die "run '$0 checksums $dir $version' first"
  repo="${RELEASE_REPO:-$default_release_repo}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "RELEASE_REPO must be owner/name, not $repo"
  if [[ -z "${GH_TOKEN:-}" ]]; then
    if [[ "$repo" == "${GITHUB_REPOSITORY:-}" ]]; then
      die "GH_TOKEN is not set; the workflow passes GITHUB_TOKEN"
    fi
    die "publishing to $repo from ${GITHUB_REPOSITORY:-this repository} needs the LINGER_RELEASE_TOKEN secret: a token with contents write access to $repo (docs/desktop-release.md)"
  fi
  command -v gh >/dev/null || die "github-release needs the GitHub CLI (gh)"
  notes="Linger desktop $version (Beta). Check downloads against SHA256SUMS.txt."
  if [[ "$repo" == "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" ]]; then
    notes="Linger desktop $version (Beta), built from $GITHUB_SHA. Check downloads against SHA256SUMS.txt."
    flags+=(--target "$GITHUB_SHA")
  fi
  if [[ "$version" == *-* ]]; then
    notes="**Prerelease** for testing, not for general use. $notes"
    flags+=(--prerelease)
  else
    # Stable releases start as drafts so subscribers and auto-updaters never
    # see placeholder notes; `publish` attaches the release notes and marks latest.
    flags+=(--draft)
  fi
  if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
    gh release upload "$tag" "$dir"/* --repo "$repo" --clobber
    echo "desktop-release: updated the $tag release of $repo"
  else
    gh release create "$tag" "$dir"/* --repo "$repo" --title "Linger Desktop $version (Beta)" --notes "$notes" "${flags[@]}"
    if [[ "$version" == *-* ]]; then
      echo "desktop-release: created the $tag prerelease of $repo"
    else
      echo "desktop-release: created draft release $tag of $repo (publish with: $0 publish $tag --notes-file <file>)"
    fi
  fi
  echo "desktop-release: https://github.com/$repo/releases/tag/$tag"
}

generated_notes_file=""
channel_sync_dir=""
cleanup_publish_temps() {
  if [[ -n "$generated_notes_file" ]]; then
    rm -f "$generated_notes_file"
    generated_notes_file=""
  fi
  if [[ -n "$channel_sync_dir" ]]; then
    rm -rf "$channel_sync_dir"
    channel_sync_dir=""
  fi
}

sync_legacy_channel_stable() {
  local repo="$1" tag="$2" version="$3" assets="$4"
  local file synced_files=() notes_file
  if ! grep -qxF "app-manifest.json" <<<"$assets" || ! grep -qxF "app-manifest.json.sig" <<<"$assets"; then
    die "refusing --sync-channel-stable for $tag: release is missing app-manifest.json or app-manifest.json.sig"
  fi
  channel_sync_dir="$(mktemp -d)"
  trap cleanup_publish_temps EXIT
  mkdir -p "$channel_sync_dir/pointer"
  local patterns=(-p app-manifest.json -p app-manifest.json.sig)
  synced_files=(app-manifest.json app-manifest.json.sig)
  for optional in changelog.json manifest-summary.json; do
    if grep -qxF "$optional" <<<"$assets"; then
      patterns+=(-p "$optional")
      synced_files+=("$optional")
    fi
  done
  gh release download "$tag" --repo "$repo" "${patterns[@]}" -D "$channel_sync_dir/pointer"
  : >"$channel_sync_dir/pointer/SHA256SUMS.txt"
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    printf '%s  %s\n' "$(sha256_of "$channel_sync_dir/pointer/$file")" "$file" >>"$channel_sync_dir/pointer/SHA256SUMS.txt"
  done < <(printf '%s\n' "${synced_files[@]}" | LC_ALL=C sort)

  notes_file="$channel_sync_dir/CHANNEL_NOTES.md"
  cat >"$notes_file" <<EOF
Legacy **stable** channel pointer synced from unified release [\`${tag}\`](https://github.com/${repo}/releases/tag/${tag}) for pre-cutover clients (e.g. \`0.2.4\`).

- Active App Version: \`${version}\`
- Unified Release: \`https://github.com/${repo}/releases/latest\`

> Temporary transition pointer (1-2 releases). Newer clients read \`releases/latest/download/app-manifest.json\` directly; delete \`channel-stable\` once legacy clients have upgraded.
EOF

  if gh release view channel-stable --repo "$repo" >/dev/null 2>&1; then
    gh release upload channel-stable "$channel_sync_dir/pointer"/* --repo "$repo" --clobber
    gh release edit channel-stable --repo "$repo" \
      --title "Linger Update Channel: stable (legacy pointer)" \
      --notes-file "$notes_file" \
      --prerelease
  else
    gh release create channel-stable "$channel_sync_dir/pointer"/* --repo "$repo" \
      --title "Linger Update Channel: stable (legacy pointer)" \
      --notes-file "$notes_file" \
      --prerelease
  fi
  echo "desktop-release: synced legacy channel-stable pointer from $tag (temporary transition switch)"
}

cmd_publish() {
  local tag="${1:-}" notes_file="" sync_channel_stable=false version repo assets required missing=() rc_jq rc_tags rc_tag
  [[ "$(release_flavor)" == "stable" ]] ||
    die "publish is only for stable releases; publish $(release_flavor) builds through scripts/ci/canary-r2-publish.mjs"
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --notes-file)
        [[ $# -ge 2 ]] || die "publish --notes-file needs a file path"
        notes_file="$2"
        shift 2
        ;;
      --sync-channel-stable)
        sync_channel_stable=true
        shift
        ;;
      *) die "unknown publish argument: $1" ;;
    esac
  done
  [[ -n "$tag" && "$tag" == desktop-v* ]] ||
    die "publish needs a stable desktop-v<version> tag (and optional --notes-file <file> / --sync-channel-stable)"
  version="${tag#desktop-v}"
  [[ "$version" =~ $version_pattern ]] ||
    die "$tag does not hold a valid version"
  [[ "$version" != *-* ]] ||
    die "publish is for stable desktop-v<version> releases, not prereleases ($tag)"
  if [[ -z "$notes_file" ]]; then
    local changelog_script="$repo_root/scripts/ci/changelog.mjs"
    local changelog_source="${CHANGELOG_SOURCE:-$repo_root/docs/changelog/releases.json}"
    [[ -f "$changelog_script" && -f "$changelog_source" ]] ||
      die "publish needs --notes-file <file> or docs/changelog/releases.json"
    node "$changelog_script" validate --file "$changelog_source" --require-version "$version" >/dev/null ||
      die "version $version is missing from $changelog_source; add it there or pass --notes-file <file>"
    generated_notes_file="$(mktemp)"
    trap cleanup_publish_temps EXIT
    node "$changelog_script" render-notes --file "$changelog_source" --version "$version" --out "$generated_notes_file" >/dev/null
    notes_file="$generated_notes_file"
  fi
  [[ -f "$notes_file" ]] ||
    die "publish needs an existing --notes-file <file>"
  grep -q '[^[:space:]]' "$notes_file" ||
    die "release notes file is empty: $notes_file"
  repo="${RELEASE_REPO:-$default_release_repo}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "RELEASE_REPO must be owner/name, not $repo"
  command -v gh >/dev/null || die "publish needs the GitHub CLI (gh)"

  assets="$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')" ||
    die "could not read release $tag in $repo"
  for required in $required_installers; do
    grep -qxF "Linger-$version-$required" <<<"$assets" || missing+=("Linger-$version-$required")
  done
  grep -qxF "SHA256SUMS.txt" <<<"$assets" || missing+=("SHA256SUMS.txt")
  if [[ "$sync_channel_stable" == true ]]; then
    grep -qxF "app-manifest.json" <<<"$assets" || missing+=("app-manifest.json")
    grep -qxF "app-manifest.json.sig" <<<"$assets" || missing+=("app-manifest.json.sig")
  fi
  if [[ ${#missing[@]} -gt 0 ]]; then
    die "refusing to publish $tag: missing required assets: ${missing[*]}"
  fi

  gh release edit "$tag" --repo "$repo" --notes-file "$notes_file" --draft=false --latest
  echo "desktop-release: published $tag as latest in $repo"
  echo "desktop-release: https://github.com/$repo/releases/tag/$tag"

  if [[ "$sync_channel_stable" == true ]]; then
    sync_legacy_channel_stable "$repo" "$tag" "$version" "$assets"
  fi

  rc_jq=".[] | select(.isPrerelease and (.isDraft | not) and (.tagName | startswith(\"desktop-v${version}-rc.\"))) | .tagName"
  if rc_tags="$(gh release list --repo "$repo" --limit 100 --json tagName,isPrerelease,isDraft --jq "$rc_jq" 2>/dev/null)"; then
    while IFS= read -r rc_tag; do
      [[ -n "$rc_tag" ]] || continue
      if gh release delete "$rc_tag" --repo "$repo" --cleanup-tag --yes; then
        echo "desktop-release: removed graduated prerelease $rc_tag"
      else
        echo "desktop-release: warning: could not remove graduated prerelease $rc_tag" >&2
      fi
    done <<<"$rc_tags"
  else
    echo "desktop-release: warning: could not list prereleases for RC cleanup" >&2
  fi
}

command="${1:-}"
shift || true
case "$command" in
  version) cmd_version "$@" ;;
  fetch-native) cmd_fetch_native "$@" ;;
  fetch-kit) cmd_fetch_kit "$@" ;;
  compile) cmd_compile "$@" ;;
  package) cmd_package "$@" ;;
  build) cmd_build "$@" ;;
  manifest) cmd_manifest "$@" ;;
  checksums) cmd_checksums "$@" ;;
  gitlab-upload) cmd_gitlab_upload "$@" ;;
  github-release) cmd_github_release "$@" ;;
  publish) cmd_publish "$@" ;;
  *) usage ;;
esac
