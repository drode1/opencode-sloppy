#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

profile=debug
if [[ "${1:-}" == "--release" ]]; then profile=release; fi
cargo build ${1:+--release} --locked --manifest-path Cargo.toml --bin opencode-sloppy-sidecar
platform=linux
case "$(uname -s)" in
Darwin) platform=darwin ;;
Linux) platform=linux ;;
MINGW* | MSYS* | CYGWIN*) platform=win32 ;;
*)
	echo "Unsupported platform" >&2
	exit 1
	;;
esac
case "$(uname -m)" in
arm64 | aarch64) arch=arm64 ;;
x86_64 | amd64) arch=x64 ;;
*)
	echo "Unsupported architecture" >&2
	exit 1
	;;
esac
destination="dist/sidecar/${platform}-${arch}"
mkdir -p "$destination"
executable=opencode-sloppy-sidecar
if [[ "$platform" == windows ]]; then executable="${executable}.exe"; fi
cp "target/$profile/$executable" "$destination/$executable"
if [[ "$platform" != windows ]]; then chmod 755 "$destination/$executable"; fi
printf 'Packaged %s\n' "$destination/$executable"
