#!/usr/bin/env bash
# Brings Cargo.lock in line with the workspace version after Release Please bumped Cargo.toml,
# so locked builds (release archives, the container image) keep working. Only the workspace's
# own crates are touched; dependencies stay as locked.
#
#   scripts/sync-lockfile.sh          # update Cargo.lock in place
#   scripts/sync-lockfile.sh --check  # simulate a version bump and prove a locked build resolves
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" = "--check" ]; then
  saved="$(mktemp -d)"
  cp Cargo.toml Cargo.lock "$saved/"
  trap 'cp "$saved/Cargo.toml" "$saved/Cargo.lock" . && rm -rf "$saved"' EXIT
  sed -i -E '0,/^version = "[0-9]+\.[0-9]+\.[0-9]+"/s//version = "99.0.0"/' Cargo.toml
  if cargo metadata --locked --format-version 1 >/dev/null 2>&1; then
    echo "expected the bump to make Cargo.lock stale" >&2
    exit 1
  fi
  cargo update --workspace --offline
  cargo metadata --locked --format-version 1 >/dev/null
  echo "a version bump plus scripts/sync-lockfile.sh keeps --locked builds working"
  exit 0
fi

cargo update --workspace
