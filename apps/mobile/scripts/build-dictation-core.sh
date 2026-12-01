#!/usr/bin/env bash
# Builds the dictation text rules (crates/dictation-android, the same rules as the Mac's
# dictation) for 64-bit ARM phones, into modules/dictation's jniLibs. Takes seconds.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mobile="$(cd "$here/.." && pwd)"
root="$(cd "$mobile/../.." && pwd)"

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/27.1.12297006}"
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-stable}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/mirna-target-android/android}"

(cd "$root" && cargo ndk -t arm64-v8a --platform 24 build --release -p dictation-android)
out="$mobile/modules/dictation/android/src/main/jniLibs/arm64-v8a"
mkdir -p "$out"
cp "$CARGO_TARGET_DIR/aarch64-linux-android/release/libmirna_dictation.so" "$out/"
echo "$out/libmirna_dictation.so"
