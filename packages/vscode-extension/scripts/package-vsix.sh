#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
EXT_DIR=$(cd -- "$SCRIPT_DIR/.." && pwd)
ROOT_DIR=$(cd -- "$EXT_DIR/../.." && pwd)
OUT_FILE="$ROOT_DIR/underroot-0.1.1.vsix"
BUILD_DIR=$(mktemp -d /tmp/underroot-vsix.XXXXXX)
trap 'rm -rf "$BUILD_DIR"' EXIT

cd "$EXT_DIR"
npm run build

cp package.json "$BUILD_DIR/package.json"
cp README.md "$BUILD_DIR/README.md"
cp "$ROOT_DIR/LICENSE" "$BUILD_DIR/LICENSE"
mkdir -p "$BUILD_DIR/dist"
cp -R dist/. "$BUILD_DIR/dist/"

cd "$BUILD_DIR"
"$ROOT_DIR/node_modules/.bin/vsce" package \
  --allow-missing-repository \
  --no-dependencies \
  --out "$OUT_FILE"
