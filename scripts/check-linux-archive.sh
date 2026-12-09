#!/usr/bin/env bash
# Proves that a Linux release archive runs on every system it is meant for. Needs Docker, readelf
# and a machine of the archive's architecture.
#
#   scripts/check-linux-archive.sh dist/orca-relay-0.2.0-x86_64-unknown-linux-gnu.tar.gz
#
# 1. No program or library in the archive asks for a newer glibc than max_glibc.
# 2. On each system: both programs start, and the relay runs with the whatsmeow connector in its
#    conformance mode and sends a message through it. The containers have no network.
set -euo pipefail

# The glibc of Ubuntu 22.04, the oldest supported system (Debian 12 has 2.36). Raising it drops
# systems: change scripts/build-archive.sh, README.md and docs/orca-setup.md with it.
max_glibc=2.35
systems=(ubuntu:22.04 debian:12-slim ubuntu:24.04 debian:13-slim ubuntu:26.04)

archive="${1:?usage: check-linux-archive.sh <archive.tar.gz>}"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
tar -xzf "$archive" -C "$dir" --strip-components 1

failed=0
for program in orca-relay whatsmeow-connector; do
  [ -x "$dir/$program" ] || { echo "$program is missing from the archive" >&2; failed=1; }
done

echo "glibc needed (at most $max_glibc):"
while IFS= read -r -d '' file; do
  [ "$(head -c 4 "$file" | tr -d '\0')" = $'\x7fELF' ] || continue
  info="$(LC_ALL=C readelf --version-info --wide "$file")"
  # Names such as GLIBC_2.34. Others (GLIBC_ABI_DT_RELR, GLIBC_PRIVATE) tie the program to some
  # newer or exact glibc, so they fail too.
  needed="$(grep -oE 'Name: GLIBC_[A-Za-z0-9_.]+' <<< "$info" | sed 's/.*GLIBC_//' | sort -uV || true)"
  newest="$(tail -n 1 <<< "$needed")"
  if [ -z "$needed" ]; then
    echo "  ${file#"$dir/"}: none"
  elif grep -qvE '^[0-9.]+$' <<< "$needed" ||
    [ "$(printf '%s\n' "$newest" "$max_glibc" | sort -V | tail -n 1)" != "$max_glibc" ]; then
    echo "  ${file#"$dir/"}: $newest, TOO NEW" >&2
    failed=1
  else
    echo "  ${file#"$dir/"}: $newest"
  fi
done < <(find "$dir" -type f -print0)
[ "$failed" = 0 ] || exit 1

# Runs inside each system, with the archive's folder as /relay.
# shellcheck disable=SC2016
smoke='
set -eu
. /etc/os-release
echo "$PRETTY_NAME, $(uname -m), $(ldd --version | head -n 1)"
export PATH="/relay:$PATH" RELAY_CONFORMANCE=1 RELAY_STATE_DIR=/tmp/state \
  RELAY_ALLOWED_NUMBERS=15551234567
orca-relay --version
whatsmeow-connector --version
export RELAY_API_TOKEN="$(orca-relay token)"
cd /tmp
orca-relay run > /tmp/relay.log 2>&1 &
relay=$!
tries=0
until orca-relay send --channel whatsapp --chat 15551234567@s.whatsapp.net --text hello > /tmp/send.log 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ] || ! kill -0 "$relay" 2> /dev/null; then
    cat /tmp/send.log /tmp/relay.log
    exit 1
  fi
  sleep 1
done
orca-relay health
kill "$relay"
wait "$relay" || { cat /tmp/relay.log; exit 1; }
echo "started, sent through whatsmeow-connector, stopped"
'
# The relay needs the system's CA certificates (the ca-certificates package), which these bare images
# lack, so they get this machine's.
certs=/etc/ssl/certs/ca-certificates.crt
for system in "${systems[@]}"; do
  echo "--- $system"
  docker run --rm --network none \
    --volume "$dir:/relay:ro" --volume "$certs:$certs:ro" "$system" sh -c "$smoke" ||
    { echo "$system: FAILED" >&2; failed=1; }
done
exit "$failed"
