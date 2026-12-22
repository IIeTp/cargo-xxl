#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p build
"${CLANG:-clang}" --target=wasm32 -std=c23 -Os -Wall -Wextra -Wpedantic -Werror -Iinclude -ffreestanding -nostdlib \
  -Wl,--no-entry -Wl,--strip-all -Wl,--export-memory \
  -Wl,--export=cargo_delivery -Wl,--export=cargo_rate -Wl,--export=cargo_exchange \
  -Wl,--export=cargo_capacity -Wl,--export=cargo_distribute -Wl,--export=cargo_weights -Wl,--export=cargo_shares \
  src/cargo.c src/web.c -o build/cargo.wasm
