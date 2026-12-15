#!/bin/sh
set -eu

# >>> release pin
STACK_VERSION='0.2.4rc6'
STACK_SOURCE_COMMIT='8637cb74fed355bb049cdfbf4f0a3aad408e375a'
STACK_NPM_VERSION='0.2.4-rc.6'
STACK_CAPABILITIES='{"anthropicMessages":"1.0","engineUpgrade":"1.1","fullShutdown":"1.0","idleSleep":"1.0","kitMigrate":"1.0","library":"2.1","memoryReclaim":"1.0","runtimeCapabilities":"1.0","runtimeIndex":"1.0","speech":"1.1","tts":"1.0"}'
# shellcheck disable=SC2034
STACK_RUNTIMES='antigravity=1.5.20 claude=2.1.326 codex=0.171.0 pi=1.5.2'
# shellcheck disable=SC2034
STACK_RUNTIME_BASELINES='antigravity=1.5.12 claude=2.1.282 codex=0.166.0 pi=1.2.0'
STACK_KIT_darwin_arm64='2f704b25ad3b7d591a4009a7d10c814befc09d6ede01c0fc0bc2da7c5fdae190'
STACK_KIT_darwin_x64='4c728cdc4c850659aaea822ed0fea195f5147c9cdedc18257ba57d37aed87f34'
STACK_KIT_linux_arm64='70131805ecb44dfaeeefec86bbeab98fbfeb885b693dc372f784bb959201e260'
STACK_KIT_linux_x64='2aa08fc831978baa7b8280a03cd1a130186040a426d8f79e289d28a612ad4813'
# <<< release pin

die() {
  printf 'stack.sh: %s\n' "$1" >&2
  exit 2
}

[ -n "${STACK_VERSION}" ] || die 'this is the unpinned template; use a released launcher'
# forced_region is exported to the child only for an explicit cn|global. An auto npm race
# picks the kit tarball mirror and must not override Python's multi-signal probe.
forced_region=
case ${SIMPLEX_REGION:-} in
  cn|global) forced_region=$SIMPLEX_REGION ;;
esac
region=${SIMPLEX_REGION:-auto}
if [ "${1:-}" = --region ]; then
  [ "$#" -ge 2 ] || die '--region requires auto, global or cn'
  region=$2
  shift 2
  case "$region" in
    cn|global) forced_region=$region ;;
    auto) forced_region= ;;
  esac
fi
case "$region" in auto | global | cn) ;; *) die '--region requires auto, global or cn' ;; esac
bootstrap=false
installed_only=false
if [ "${1:-}" = --bootstrap-json ]; then
  bootstrap=true
  shift
  if [ "${1:-}" = --installed-only ]; then installed_only=true; shift; fi
  [ "$#" -eq 0 ] || die 'usage: --bootstrap-json [--installed-only]'
elif [ "${1:-}" = --installed-only ]; then
  die '--installed-only requires --bootstrap-json'
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64 | Linux-amd64) target=linux-x64; kit=${STACK_KIT_linux_x64} ;;
  Linux-aarch64 | Linux-arm64) target=linux-arm64; kit=${STACK_KIT_linux_arm64} ;;
  Darwin-arm64) target=darwin-arm64; kit=${STACK_KIT_darwin_arm64} ;;
  Darwin-x86_64) target=darwin-x64; kit=${STACK_KIT_darwin_x64} ;;
  *) die 'no localmodels kit for this platform; on Windows use stack.ps1' ;;
esac
[ -n "${kit}" ] || die "release ${STACK_VERSION} has no ${target} kit"
manifest='' inventory='' bytes='' files='' entries='' python='' modules=''
rt_package='' rt_version='' rt_py_version='' rt_py_release='' rt_source_sha=''
rt_kit='' rt_manifest='' rt_inventory='' rt_bytes='' rt_files='' rt_entries=''
# >>> bootstrap targets
case "$target" in
  darwin-arm64) manifest='704562a54eb6948a3bacaa0e0e37cfb6be1b80d5e1d7ed867fec56b26ad831ca'; inventory='06c9380d5a7c62e4d9d873543f936d0306a91c62ce08408a054e5b093edd33fc'; bytes='2460472'; files='360'; entries='373'; python='python/bin/python3.12'; modules='modules'; rt_package='@simplexai/localmodels-python-darwin-arm64'; rt_version='3.12.16-r20261026.h82f48b18154f'; rt_py_version='3.12.16'; rt_py_release='20261026'; rt_source_sha='353d5f1b4fd2715e7053f12f068435d5bbad16b91e057006b5d01e0925709a7e'; rt_kit='cc6c29d6a057dc1bbad229fd65671d3736f2bbac39a2edd5ca1f6347679912a7'; rt_manifest='9f140e7f633bf42f061dd0f15eb50ab4e534c3aa350390f029445aded4d7f09d'; rt_inventory='5947a0bfd5b8e5afc508c3e36a554a067aeb3767bdfb36b9186210b2bdeb7f4e'; rt_bytes='11374357'; rt_files='1012'; rt_entries='1135' ;;
  darwin-x64) manifest='c9dd52edf78d99d5f97205416508c6e63f25ae3b50cd802bd34e49c1c460781d'; inventory='79a66d2a0987523067586d30942f7ff283e5fde970ccd3b0376beecd7fc411fe'; bytes='2460461'; files='360'; entries='373'; python='python/bin/python3.12'; modules='modules'; rt_package='@simplexai/localmodels-python-darwin-x64'; rt_version='3.12.16-r20261026.h32fd714fca58'; rt_py_version='3.12.16'; rt_py_release='20261026'; rt_source_sha='37c38fda76fec1fbf310adcbafb7f0d96af13b5511bf8ea954c3aa8eec185734'; rt_kit='649f04f7ce8a8b6b1bbcbef4412ed39632c1d12ffb50e15d85bf6ff7fbf114ae'; rt_manifest='467235a6d44d665bbfdc4b5e52490e4f7b59e267676fa37c4e197648f9289899'; rt_inventory='78896fc4f45f5bc41e84b0bb541bd7555ec40845a7e02f1e090e32749078cb27'; rt_bytes='11218377'; rt_files='1012'; rt_entries='1135' ;;
  linux-arm64) manifest='07cddf8d3000c8a5dc7961b91cc2655dfa516cdcf4e4ae1b1667fb0adfd90cd8'; inventory='63ebd7c6b0533bbf5d0d114e8b99a5174d0fbb9b47f2555d4cd16bc3d30bcaa0'; bytes='2460465'; files='360'; entries='373'; python='python/bin/python3.12'; modules='modules'; rt_package='@simplexai/localmodels-python-linux-arm64'; rt_version='3.12.16-r20261026.h28dca84b1a05'; rt_py_version='3.12.16'; rt_py_release='20261026'; rt_source_sha='bb4b6392670c5d3f93876996fcaa19858a4a413a0c7720144c18b0d6f1f0db2d'; rt_kit='82bd3cb6225f65c9481f4debfa5ca44d5835978ad409d6421d45729153285679'; rt_manifest='78474c97a4e83631233ed02d58751eef912f46261a53289b38864eb8e9be19c0'; rt_inventory='17c85514b241ff2681da86c1d91c7edafd7ab7bf17ff5c7463ea4a33b3157633'; rt_bytes='12537685'; rt_files='1206'; rt_entries='1345' ;;
  linux-x64) manifest='6c1fbc19914573cd2f1f6eb02a228b5034bd6c2f17764f4f5082bd16c5930911'; inventory='74085b7dad9f8738b2ea18a32a29a7377cdd40fc9d97ab258b5bef753d54bcfb'; bytes='2460466'; files='360'; entries='373'; python='python/bin/python3.12'; modules='modules'; rt_package='@simplexai/localmodels-python-linux-x64'; rt_version='3.12.16-r20261026.h95d6e95f601e'; rt_py_version='3.12.16'; rt_py_release='20261026'; rt_source_sha='ce4f6d0a6cfdb3bed6e44c2f9affd85943c76a42e25ad3a259002f31d6fb8a20'; rt_kit='b60f6e3da0e78a5314a11a4f5f2081d407a07dae49da294b34ac2b33518edc0d'; rt_manifest='3addfa618a2a791f5d18e77ba529d9cb08c891d49b89815e63f23f123846ad4c'; rt_inventory='17855f39c8f82182e7b0c71631fe606a3999833e3100d327fb77d37ebc9aacc3'; rt_bytes='15702527'; rt_files='1206'; rt_entries='1345' ;;
  *) die 'release lacks bootstrap pins' ;;
esac
# <<< bootstrap targets
if [ -z "$inventory" ] || [ -z "$rt_inventory" ]; then
  die 'release lacks bootstrap pins'
fi

root=${LOCALMODELS_KIT_HOME:-${XDG_CACHE_HOME:-${HOME}/.cache}/simplex-localmodels/kits}
case "$root" in /*) ;; *) root=$PWD/$root ;; esac
while [ "$root" != / ] && [ "${root%/}" != "$root" ]; do root=${root%/}; done
final=$root/$kit
runtime_root=$root/python
runtime_final=$runtime_root/$rt_kit
owner=$(id -u)
staging=''
lock=''
child=''
region_resolved=false
downloader=''

cleanup() {
  if [ -n "$child" ]; then kill "$child" 2>/dev/null || :; wait "$child" 2>/dev/null || :; fi
  if [ -n "$staging" ]; then
    find "$staging" -type d -user "$owner" -exec chmod 0700 {} + 2>/dev/null || :
    rm -rf "$staging" 2>/dev/null || printf 'stack.sh: staging cleanup failed\n' >&2
  fi
  if [ -n "$lock" ]; then rmdir "$lock" 2>/dev/null || :; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

sha256_of() (
  if [ "$1" != - ]; then exec < "$1"; fi
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | cut -d ' ' -f 1
  else
    die 'sha256sum or shasum is required'
  fi
)

private_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] &&
    [ -z "$(find "$1" -prune \( ! -user "$owner" -o -perm -0040 -o -perm -0020 -o -perm -0010 -o -perm -0004 -o -perm -0002 -o -perm -0001 \) -print)" ]
}

private_root() {
  private_dir "$root" || return 1
  ancestor=$(dirname "$root")
  while :; do
    [ ! -L "$ancestor" ] || return 1
    bad_parent=$(find "$ancestor" -prune \( \( ! -user "$owner" ! -user 0 \) -o \( \( -perm -0020 -o -perm -0002 \) ! -perm -1000 \) \) -print) || return 1
    [ -z "$bad_parent" ] || return 1
    [ "$ancestor" != / ] || break
    ancestor=$(dirname "$ancestor")
  done
}

verify_payload_tree() (
  directory=$1
  exp_files=$2
  exp_entries=$3
  exp_inv=$4
  exp_manifest=$5
  manifest_name=$6
  exp_identity=$7
  prefix=$8
  exec_rel=$9
  [ -d "$directory" ] && [ ! -L "$directory" ] || exit 1
  bad=$(find "$directory" \( ! -user "$owner" -o ! \( -type d -o -type f \) -o \( -type d ! -perm 0700 \) -o \( -type f ! \( -perm 0600 -o -perm 0700 \) \) -o \( -type f -links +1 \) \) -print) || exit 1
  [ -z "$bad" ] || exit 1
  if [ -n "$exec_rel" ]; then [ -x "$directory/$exec_rel" ] || exit 1; fi
  [ "$(find "$directory" -type f | wc -l | tr -d ' ')" = "$exp_files" ] || exit 1
  [ "$(find "$directory" | wc -l | tr -d ' ')" = "$exp_entries" ] || exit 1
  [ "$(sha256_of "$directory/bootstrap.sha256")" = "$exp_inv" ] || exit 1
  [ "$(sha256_of "$directory/$manifest_name")" = "$exp_manifest" ] || exit 1
  [ "$(cat "$directory/bootstrap.identity")" = "$exp_identity" ] || exit 1
  reconstructed=$(LC_ALL=C awk -v prefix="$prefix" -v mf="$manifest_name" '
    BEGIN {printf "%s,\"assets\":{", prefix}
    $2!=mf && $2!="bootstrap.identity" {
      if(n++) printf ","
      printf "\"%s\":\"%s\"", $2, $1
    }
    END {printf "}}"}
  ' "$directory/bootstrap.sha256" | sha256_of -)
  [ "$reconstructed" = "$exp_manifest" ] || exit 1
  cd "$directory"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c bootstrap.sha256 >/dev/null 2>&1
  else
    shasum -a 256 -c bootstrap.sha256 >/dev/null 2>&1
  fi
) 2>/dev/null

verify_kit_tree() {
  platform=${target%-*}
  arch=${target##*-}
  rt_json="{\"package\":\"$rt_package\",\"version\":\"$rt_version\",\"sha256\":\"$rt_kit\",\"bytes\":$rt_bytes,\"manifestSha256\":\"$rt_manifest\",\"python\":\"$python\"}"
  kit_prefix="{\"schemaVersion\":2,\"archiveLayout\":\"npm-package-v2\",\"platform\":\"$platform\",\"arch\":\"$arch\",\"sourceCommit\":\"$STACK_SOURCE_COMMIT\",\"python\":\"$python\",\"pythonRuntime\":$rt_json,\"moduleDir\":\"$modules\",\"version\":\"$STACK_VERSION\",\"capabilities\":$STACK_CAPABILITIES"
  verify_payload_tree "$1" "$files" "$entries" "$inventory" "$manifest" "tool.json" \
    "$target $STACK_SOURCE_COMMIT $STACK_VERSION $python $modules $rt_kit" "$kit_prefix" ""
}

verify_runtime_tree() {
  platform=${target%-*}
  arch=${target##*-}
  rt_prefix="{\"schemaVersion\":1,\"kind\":\"python-runtime\",\"platform\":\"$platform\",\"arch\":\"$arch\",\"pythonVersion\":\"$rt_py_version\",\"pythonRelease\":\"$rt_py_release\",\"sourceSha256\":\"$rt_source_sha\",\"python\":\"$python\""
  verify_payload_tree "$1" "$rt_files" "$rt_entries" "$rt_inventory" "$rt_manifest" "runtime.json" \
    "$target $rt_version $python" "$rt_prefix" "$python"
}

curl_protocol() {
  case "$1" in
    http://127.0.0.1:* | http://localhost:*)
      if [ -n "${SIMPLEX_NPM_REGISTRY:-}${LOCALMODELS_KIT_BASE_URL:-}${LOCALMODELS_RUNTIME_BASE_URL:-}" ]; then
        printf '=http,https'
        return
      fi ;;
  esac
  printf '=https'
}

select_downloader() {
  if [ -n "$downloader" ]; then return; fi
  if command -v curl >/dev/null 2>&1; then
    downloader=curl
    return
  fi
  downloader=wget
  wget_requirement='curl or GNU Wget is required; BusyBox wget cannot restrict redirects to HTTPS (on Alpine: apk add curl)'
  wget_version=$(wget --version 2>/dev/null) || wget_version=''
  case "$wget_version" in *'GNU Wget'*) ;; *) die "$wget_requirement" ;; esac
  wget_help=$(wget --help 2>/dev/null) || wget_help=''
  for wget_option in --https-only --max-redirect --server-response --ca-certificate; do
    case "$wget_help" in *"$wget_option"*) ;; *) die "$wget_requirement" ;; esac
  done
}

wget_secure() {
  wget_url=$1 wget_output=$2 wget_timeout=$3 wget_range=${4:-}
  wget_hops=0 wget_child=''
  wget_headers=$(mktemp "$staging/.wget-headers.XXXXXX") || return 1
  trap 'if [ -n "$wget_child" ]; then kill "$wget_child" 2>/dev/null || :; wait "$wget_child" 2>/dev/null || :; fi; rm -f "$wget_headers"' EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  while :; do
    case "$wget_url" in
      https://*) ;;
      http://127.0.0.1:* | http://localhost:*) [ "$wget_hops" -eq 0 ] && [ "$(curl_protocol "$wget_url")" = '=http,https' ] || return 1 ;;
      *) return 1 ;;
    esac
    wget_authority=${wget_url#*://}; wget_authority=${wget_authority%%/*}
    case "$wget_authority" in *@*) return 1 ;; esac
    set -- -q --https-only --max-redirect=0 --server-response --tries=1 --timeout="$wget_timeout" -O "$wget_output"
    if [ -n "${SSL_CERT_FILE:-}" ]; then set -- --ca-certificate "$SSL_CERT_FILE" "$@"; fi
    if [ "$wget_range" = range ]; then set -- --header='Range: bytes=0-262143' "$@"; fi
    wget "$@" "$wget_url" 2>"$wget_headers" &
    wget_child=$! wget_status=0
    wait "$wget_child" || wget_status=$?
    wget_child=''
    [ "$wget_status" -ne 0 ] || return 0
    wget_code=$(LC_ALL=C awk '/^[[:space:]]*HTTP\// {code=$2} END {print code}' "$wget_headers")
    case "$wget_code" in 301 | 302 | 303 | 307 | 308) ;; *) return "$wget_status" ;; esac
    [ "$wget_hops" -lt 5 ] || return 1
    wget_location=$(LC_ALL=C awk '/^[[:space:]]+/ && tolower($1)=="location:" {sub(/^[^:]*:[[:space:]]*/, ""); sub(/\r$/, ""); target=$0} END {print target}' "$wget_headers")
    case "$wget_location" in
      https://*) wget_url=$wget_location ;;
      //*) wget_url=https:$wget_location ;;
      /*) wget_url=$(printf '%s' "$wget_url" | cut -d / -f 1-3)$wget_location ;;
      *://* | '') return 1 ;;
      *) wget_url=${wget_url%/*}/$wget_location ;;
    esac
    wget_hops=$((wget_hops + 1))
  done
}

fetch() {
  fetch_url=$1
  fetch_out=$2
  fetch_max=$3
  if [ "$downloader" = curl ]; then
    (ulimit -f "$(( (fetch_max + 511) / 512 ))"; exec curl -q -fsSL --proto "$(curl_protocol "$fetch_url")" --proto-redir '=https' --max-redirs 5 --retry 2 --connect-timeout 15 --max-time 300 --max-filesize "$fetch_max" -o "$fetch_out" "$fetch_url") 2>/dev/null &
  else
    (ulimit -f "$(( (fetch_max + 511) / 512 ))"; wget_secure "$fetch_url" "$fetch_out" 300) 2>/dev/null &
  fi
  child=$!
  status=0
  wait "$child" || status=$?
  child=''
  return "$status"
}

npm_url_for() {
  case "$1" in
    cn) base=https://registry.npmmirror.com ;;
    global) base=https://registry.npmjs.org ;;
  esac
  base=${SIMPLEX_NPM_REGISTRY:-$base}
  printf '%s/@simplexai/%s/-/%s-%s.tgz\n' "${base%/}" "$2" "$2" "$3"
}

probe() (
  probe_url=$(npm_url_for "$1" "localmodels-$target" "$STACK_NPM_VERSION")
  if [ "$downloader" = curl ]; then
    curl -q -fsSL --proto "$(curl_protocol "$probe_url")" --proto-redir '=https' --max-redirs 5 --range 0-262143 --max-time 5 -o /dev/null "$probe_url" 2>/dev/null || exit 0
  else
    wget_secure "$probe_url" /dev/null 5 range 2>/dev/null || exit 0
  fi
  if mkdir "$staging/winner" 2>/dev/null; then printf '%s\n' "$1" > "$staging/winner/region"; fi
)

resolve_region() {
  if "$region_resolved"; then return; fi
  if [ "$region" = auto ] && [ -n "${LOCALMODELS_KIT_BASE_URL:-}" ]; then region=global; fi
  if [ "$region" = auto ]; then
    probe global & global_probe=$!
    probe cn & cn_probe=$!
    (sleep 5; kill "$global_probe" "$cn_probe" 2>/dev/null || :) & probe_timer=$!
    wait "$global_probe" || :
    wait "$cn_probe" || :
    kill "$probe_timer" 2>/dev/null || :
    wait "$probe_timer" || :
    region=global
    if [ -f "$staging/winner/region" ]; then region=$(cat "$staging/winner/region"); fi
  fi
  region_resolved=true
  printf 'stack.sh: using npm mirror %s (%s)\n' "$(npm_url_for "$region" "localmodels-$target" "$STACK_NPM_VERSION" | cut -d / -f 3)" "$region" >&2
}

ensure_root() {
  umask 077
  if [ ! -e "$root" ] && [ ! -L "$root" ]; then
    mkdir -p "$root" 2>/dev/null || die 'could not create cache root'
  fi
  # shellcheck disable=SC2015  # die exits, so "A && B || die" is a guard
  [ -d "$root" ] && [ ! -L "$root" ] &&
    [ -z "$(find "$root" -prune ! -user "$owner" -print)" ] || die 'cache root must be an owned directory'
  chmod 0700 "$root" 2>/dev/null || die 'could not protect cache root'
  private_root || die 'cache root must be a private owned directory'
}

ensure_runtime_root() {
  umask 077
  if [ ! -e "$runtime_root" ] && [ ! -L "$runtime_root" ]; then
    mkdir -p "$runtime_root" 2>/dev/null || die 'could not create python runtime root'
  fi
  # shellcheck disable=SC2015  # die exits, so "A && B || die" is a guard
  [ -d "$runtime_root" ] && [ ! -L "$runtime_root" ] &&
    [ -z "$(find "$runtime_root" -prune ! -user "$owner" -print)" ] || die 'python runtime root must be an owned directory'
  chmod 0700 "$runtime_root" 2>/dev/null || die 'could not protect python runtime root'
  private_dir "$runtime_root" || die 'python runtime root must be a private owned directory'
}

install_archive() {
  kind=$1
  lock_path=$2
  dest_dir=$3
  exp_sha=$4
  exp_bytes=$5
  pkg_short=$6
  pkg_ver=$7
  custom_url=$8
  exec_rel=$9

  attempts=0
  while ! mkdir "$lock_path" 2>/dev/null; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 120 ] || die 'cache lock timeout; retry after the other bootstrap exits'
    sleep 1 &
    child=$!
    wait "$child"
    child=''
  done
  lock=$lock_path
  if [ "$kind" = kit ]; then
    if verify_kit_tree "$dest_dir"; then rmdir "$lock" 2>/dev/null || :; lock=''; return; fi
  else
    if verify_runtime_tree "$dest_dir"; then rmdir "$lock" 2>/dev/null || :; lock=''; return; fi
  fi
  if [ -e "$dest_dir" ] || [ -L "$dest_dir" ]; then
    # shellcheck disable=SC2015  # die exits, so "A && B || die" is a guard
    [ -d "$dest_dir" ] && [ ! -L "$dest_dir" ] || die 'cache kit must be an owned directory'
    [ -z "$(find "$dest_dir" -prune ! -user "$owner" -print)" ] || die 'cache kit must be an owned directory'
  fi
  staging=$(mktemp -d "$root/.staging.XXXXXX") || die 'could not create staging directory'
  select_downloader
  if [ "$kind" = kit ]; then
    printf 'stack.sh: downloading localmodels %s\n' "$STACK_VERSION" >&2
  else
    printf 'stack.sh: downloading python runtime %s\n' "$rt_py_version" >&2
  fi
  resolve_region
  if [ -n "$custom_url" ]; then
    fetch "$custom_url" "$staging/archive.tgz" "$exp_bytes" || die 'download failed'
  elif ! fetch "$(npm_url_for "$region" "$pkg_short" "$pkg_ver")" "$staging/archive.tgz" "$exp_bytes"; then
    if [ "$region" = cn ]; then region=global; else region=cn; fi
    fetch "$(npm_url_for "$region" "$pkg_short" "$pkg_ver")" "$staging/archive.tgz" "$exp_bytes" || die 'download failed from both npm registries'
  fi
  # shellcheck disable=SC2015  # die exits, so "A && B || die" is a guard
  [ "$(wc -c < "$staging/archive.tgz" | tr -d ' ')" = "$exp_bytes" ] &&
    [ "$(sha256_of "$staging/archive.tgz")" = "$exp_sha" ] || die 'archive SHA256 mismatch or size mismatch'
  tar -tzf "$staging/archive.tgz" > "$staging/names" 2>/dev/null || die 'invalid kit archive'
  LC_ALL=C awk '
    !/^package\// {exit 1}
    /[^A-Za-z0-9_.+\/-]/ {exit 1}
    /^\// {exit 1}
    {sub(/\/$/, ""); n=split($0,p,"/"); for(i=1;i<=n;i++)
      if(p[i]=="" || p[i]=="." || p[i]==".." || p[i]~/\.$/ ||
        tolower(p[i])~/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/) exit 1}
  ' "$staging/names" || die 'unsafe kit archive path'
  tar -tvzf "$staging/archive.tgz" > "$staging/members" 2>/dev/null || die 'invalid kit archive'
  LC_ALL=C awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d" {exit 1}' "$staging/members" || die 'linked or special kit archive member'
  size_column=3
  [ "$(uname -s)" != Darwin ] || size_column=5
  LC_ALL=C awk -v column="$size_column" '
    $column !~ /^[0-9]+$/ {exit 1}
    {size+=$column; if(size>1073741824) exit 1}
  ' "$staging/members" || die 'kit archive exceeds extracted size limit'
  mkdir "$staging/payload" 2>/dev/null || die 'could not create kit directory'
  tar -xzf "$staging/archive.tgz" --strip-components=1 -C "$staging/payload" 2>/dev/null &
  child=$!
  wait "$child" || die 'could not unpack kit'
  child=''
  chmod 0700 "$staging/payload/$exec_rel" 2>/dev/null || die 'could not restore executables'
  find "$staging/payload" -type f -exec chmod u+rw,go-rwx {} + 2>/dev/null || die 'could not protect kit files'
  find "$staging/payload" -type d -exec chmod 0700 {} + 2>/dev/null || die 'could not protect kit directories'
  if [ "$kind" = kit ]; then
    verify_kit_tree "$staging/payload" || die 'downloaded kit failed verification'
  else
    verify_runtime_tree "$staging/payload" || die 'downloaded runtime failed verification'
  fi
  if [ -e "$dest_dir" ]; then
    chmod u+w "$dest_dir" 2>/dev/null || die 'could not reopen damaged kit'
    mv "$dest_dir" "$staging/invalid" 2>/dev/null || die 'could not quarantine damaged kit'
  fi
  mv "$staging/payload" "$dest_dir" 2>/dev/null || die 'could not activate kit'
  find "$staging" -type d -user "$owner" -exec chmod 0700 {} + 2>/dev/null || :
  rm -rf "$staging" 2>/dev/null || printf 'stack.sh: staging cleanup failed\n' >&2
  staging=''
  rmdir "$lock" 2>/dev/null || :
  lock=''
}

install_kit() {
  kit_custom_url=''
  if [ -n "${LOCALMODELS_KIT_BASE_URL:-}" ]; then
    kit_custom_url="${LOCALMODELS_KIT_BASE_URL%/}/${target}.tgz"
  fi
  install_archive kit "$root/.lock-$kit" "$final" "$kit" "$bytes" \
    "localmodels-$target" "$STACK_NPM_VERSION" "$kit_custom_url" "kit.py"
}

install_runtime() {
  rt_custom_url=''
  if [ -n "${LOCALMODELS_RUNTIME_BASE_URL:-}" ]; then
    rt_custom_url="${LOCALMODELS_RUNTIME_BASE_URL%/}/${target}.tgz"
  elif [ -n "${LOCALMODELS_KIT_BASE_URL:-}" ]; then
    rt_custom_url="${LOCALMODELS_KIT_BASE_URL%/}/runtimes/${target}.tgz"
  fi
  install_archive runtime "$root/.lock-python-$rt_kit" "$runtime_final" "$rt_kit" "$rt_bytes" \
    "localmodels-python-$target" "$rt_version" "$rt_custom_url" "$python"
}

if ! private_root || ! verify_kit_tree "$final" || ! private_dir "$runtime_root" || ! verify_runtime_tree "$runtime_final"; then
  "$installed_only" && die 'installed kit validation failed'
  ensure_root
  if ! verify_kit_tree "$final"; then
    install_kit
  fi
  if ! private_dir "$runtime_root" || ! verify_runtime_tree "$runtime_final"; then
    ensure_runtime_root
    install_runtime
  fi
fi
cleanup
staging=''
lock=''
if [ -n "$forced_region" ]; then
  SIMPLEX_REGION=$forced_region
else
  SIMPLEX_REGION=auto
fi
export SIMPLEX_REGION
final=$(cd "$final" && pwd -P) || die 'could not resolve verified kit location'
runtime_final=$(cd "$runtime_final" && pwd -P) || die 'could not resolve verified runtime location'
if "$bootstrap"; then
  exec "$runtime_final/$python" -I -B "$final/kit.py" describe "$STACK_VERSION" "$target" \
    "$STACK_SOURCE_COMMIT" "$kit" "$manifest" "$python" "$modules" \
    "$runtime_final" "$rt_kit" "$rt_manifest"
fi
[ "$#" -gt 0 ] || set -- --help
exec "$runtime_final/$python" -I -B "$final/kit.py" run stack "$@"
