#!/usr/bin/env bash
set -euo pipefail

host=${1:?rustup host triple is required}
expected=${2:?rustup-init SHA-256 is required}
channel=${3:?Rust toolchain channel is required}
target=${4:-}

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
elif command -v shasum >/dev/null 2>&1; then
	actual=$(shasum -a 256 "$installer" | awk '{print $1}')
else
	printf '%s\n' 'sha256sum or shasum is required to verify rustup-init' >&2
	exit 1
fi
if [[ $actual != "$expected" ]]; then
	printf 'rustup-init SHA-256 mismatch for %s: expected %s, got %s\n' "$host" "$expected" "$actual" >&2
	exit 1
fi
chmod +x "$installer"

export PATH="$HOME/.cargo/bin:$PATH"
"$installer" -y --default-toolchain none --profile minimal --no-modify-path
rustup toolchain install "$channel" --profile minimal --no-self-update
if [[ -n $target ]]; then
	rustup target add "$target" --toolchain "$channel"
fi
rustup default "$channel"
if [[ -n ${GITHUB_PATH:-} ]]; then
	printf '%s\n' "$HOME/.cargo/bin" >>"$GITHUB_PATH"
fi
