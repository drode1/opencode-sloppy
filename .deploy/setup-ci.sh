#!/usr/bin/env bash
set -euo pipefail

if [[ -f rust-toolchain.toml ]]; then
  channel=$(python3 -c 'import sys, tomllib; print(tomllib.load(open(sys.argv[1], "rb"))["toolchain"]["channel"])' rust-toolchain.toml)
  bash .deploy/setup-rust.sh \
    x86_64-unknown-linux-gnu \
    20a06e644b0d9bd2fbdbfd52d42540bdde820ea7df86e92e533c073da0cdd43c \
    "$channel" \
    wasm32-unknown-unknown
fi

if [[ -f package-lock.json ]]; then
  npm ci
fi
