#!/usr/bin/env bash
set -euo pipefail

host=${1:?rustup host triple is required}
expected=${2:?rustup-init SHA-256 is required}
channel=${3:?Rust toolchain channel is required}

case "$host" in
*windows*) suffix=".exe" ;;
*) suffix="" ;;
esac

directory=$(mktemp -d)
installer="$directory/rustup-init$suffix"
trap 'rm -rf -- "$directory"' EXIT

curl --fail --silent --show-error --location \
	"https://static.rust-lang.org/rustup/archive/1.28.2/$host/rustup-init$suffix" \
	--output "$installer"

if command -v sha256sum >/dev/null 2>&1; then
	actual=$(sha256sum "$installer" | awk '{print $1}')
else
	actual=$(shasum -a 256 "$installer" | awk '{print $1}')
fi
test "$actual" = "$expected"
chmod +x "$installer"

export PATH="$HOME/.cargo/bin:$PATH"
"$installer" -y --default-toolchain none --profile minimal --no-modify-path
rustup toolchain install "$channel" --profile minimal --no-self-update
