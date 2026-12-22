#!/usr/bin/env bash
# Builds the release archive of one system into dist/ and prints its path: orca-relay with every
# feature, the whatsmeow connector, README, LICENSE, CHANGELOG and the example settings.
#
#   scripts/build-archive.sh <version> <target>    # 0.2.0 x86_64-unknown-linux-gnu
#
# A program linked on Linux needs at least the glibc symbols it picked up from the build system, so
# the Linux relay is compiled and linked in a container of the oldest system the archives support.
# That needs Docker and a machine of the target's architecture. The Rust toolchain comes from the
# host: it runs on much older systems itself. The connector is static Go and needs no glibc.
set -euo pipefail
cd "$(dirname "$0")/.."

# The oldest supported system. Keep it in step with scripts/check-linux-archive.sh.
linux_image=ubuntu:22.04

version="${1:?usage: build-archive.sh <version> <target>}"
target="${2:?usage: build-archive.sh <version> <target>}"

case "$target" in
  x86_64-*) goarch=amd64 ;;
  aarch64-*) goarch=arm64 ;;
  *) echo "unknown architecture: $target" >&2; exit 1 ;;
esac
ext=""
case "$target" in
  *-linux-gnu) goos=linux ;;
  *-windows-msvc) goos=windows; ext=.exe ;;
  *-apple-darwin) goos=darwin ;;
  *) echo "unknown system: $target" >&2; exit 1 ;;
esac

build=(build --release --locked -p orca-relay --features "whatsapp-rust,tls" --target "$target")
if [ "$goos" = linux ]; then
  if [ "$(uname -m)" != "${target%%-*}" ]; then
    echo "$target is built on a ${target%%-*} machine, this one is $(uname -m)" >&2
    exit 1
  fi
  # Its own target folder: build scripts compiled on the host may not start in the container.
  target_dir="$PWD/target/linux-archive"
  cargo_home="${CARGO_HOME:-$HOME/.cargo}"
  toolchain="$(rustc --print sysroot)"
  mkdir -p "$target_dir" "$cargo_home/registry" "$cargo_home/git"
  docker build --quiet --pull --tag orca-relay-linux-build - >&2 <<DOCKERFILE
FROM $linux_image
RUN apt-get update && apt-get install -y --no-install-recommends gcc g++ libc6-dev make cmake ca-certificates
DOCKERFILE
  # Only the toolchain and the crate caches are mounted, not the rest of the cargo home, where
  # cargo keeps registry credentials.
  docker run --rm --user "$(id -u):$(id -g)" \
    --volume "$PWD:$PWD" --workdir "$PWD" \
    --volume "$toolchain:/toolchain:ro" \
    --volume "$cargo_home/registry:/cargo/registry" --volume "$cargo_home/git:/cargo/git" \
    --env HOME=/tmp --env CARGO_HOME=/cargo --env CARGO_TARGET_DIR="$target_dir" \
    --env CARGO_TERM_COLOR --env CARGO_INCREMENTAL --env ORCA_RELAY_RELEASE \
    --env PATH=/toolchain/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    orca-relay-linux-build cargo "${build[@]}" >&2
else
  target_dir="$PWD/target"
  cargo "${build[@]}" >&2
fi

name="orca-relay-$version-$target"
rm -rf "dist/$name"
mkdir -p "dist/$name"
(cd connectors/whatsmeow && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
  go build -trimpath -ldflags "-s -w -X main.version=$version" -o "../../dist/$name/whatsmeow-connector$ext" .) >&2
cp "$target_dir/$target/release/orca-relay$ext" README.md LICENSE CHANGELOG.md relay.example.toml .env.example "dist/$name/"

cd dist
if [ "$goos" = windows ]; then
  rm -f "$name.zip"
  if command -v 7z > /dev/null; then
    7z a -tzip "$name.zip" "$name" > /dev/null
  else
    powershell -NoProfile -Command "Compress-Archive -Path '$name' -DestinationPath '$name.zip'"
  fi
  echo "dist/$name.zip"
else
  tar -czf "$name.tar.gz" "$name"
  echo "dist/$name.tar.gz"
fi
