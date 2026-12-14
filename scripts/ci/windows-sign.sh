#!/usr/bin/env bash
set -euo pipefail

# Authenticode-signs Windows files through SSL.com eSigner cloud signing with
# Jsign. Publicly trusted code signing keys must stay in hardware, so no
# certificate file exists to hand to the runner; eSigner signs the file hash
# remotely. Runs on Linux and needs Java on PATH.
#
#   windows-sign.sh configured    exit 0 when the eSigner variables are set
#   windows-sign.sh install       download the pinned Jsign jar into
#                                 RUNNER_TEMP (or TMPDIR) and export JSIGN_JAR
#                                 through GITHUB_ENV when it is set
#   windows-sign.sh sign FILE...  sign each file in place with an RFC 3161
#                                 timestamp
#
# Environment:
#   ESIGNER_USERNAME, ESIGNER_PASSWORD
#                         SSL.com account that owns the certificate
#   ESIGNER_CREDENTIAL_ID eSigner credential ID of the code signing certificate
#   ESIGNER_TOTP_SECRET   base64 TOTP secret shown when the certificate was
#                         enrolled in eSigner
#   ESIGNER_ENDPOINT      eSigner API (https://cs.ssl.com; the sandbox is
#                         https://cs-try.ssl.com)
#   JSIGN_JAR             Jsign jar; `install` sets it

JSIGN_VERSION=7.6
JSIGN_SHA256=6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5

die() {
  echo "windows-sign: $*" >&2
  exit 1
}

configured() {
  [[ -n "${ESIGNER_USERNAME:-}" && -n "${ESIGNER_PASSWORD:-}" &&
    -n "${ESIGNER_CREDENTIAL_ID:-}" && -n "${ESIGNER_TOTP_SECRET:-}" ]]
}

cmd_install() {
  local dir jar
  dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jsign"
  jar="$dir/jsign-$JSIGN_VERSION.jar"
  mkdir -p "$dir"
  if [[ ! -f "$jar" ]]; then
    curl -fsSL --retry 3 -o "$jar.part" \
      "https://github.com/ebourg/jsign/releases/download/$JSIGN_VERSION/jsign-$JSIGN_VERSION.jar"
    echo "$JSIGN_SHA256  $jar.part" | sha256sum -c - >/dev/null
    mv "$jar.part" "$jar"
  fi
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    echo "JSIGN_JAR=$jar" >>"$GITHUB_ENV"
  fi
  echo "$jar"
}

cmd_sign() {
  (($# > 0)) || die "sign needs at least one file"
  configured || die "ESIGNER_USERNAME, ESIGNER_PASSWORD, ESIGNER_CREDENTIAL_ID and ESIGNER_TOTP_SECRET are required"
  [[ -f "${JSIGN_JAR:-}" ]] || die "JSIGN_JAR is not set; run '$0 install' first"
  command -v java >/dev/null || die "java is not installed"
  # Jsign reads both secrets from the environment, so neither reaches the
  # process list or the log.
  export WINDOWS_SIGN_STOREPASS="$ESIGNER_USERNAME|$ESIGNER_PASSWORD"
  local file
  for file in "$@"; do
    [[ -f "$file" ]] || die "no such file: $file"
    echo "windows-sign: signing $file"
    java -jar "$JSIGN_JAR" \
      --storetype ESIGNER \
      --keystore "${ESIGNER_ENDPOINT:-https://cs.ssl.com}" \
      --storepass env:WINDOWS_SIGN_STOREPASS \
      --keypass env:ESIGNER_TOTP_SECRET \
      --alias "$ESIGNER_CREDENTIAL_ID" \
      --name Linger \
      --tsaurl http://ts.ssl.com \
      --tsmode RFC3161 \
      "$file"
  done
}

case "${1:-}" in
  configured) configured ;;
  install) cmd_install ;;
  sign)
    shift
    cmd_sign "$@"
    ;;
  *) die "usage: $0 configured | install | sign FILE..." ;;
esac
