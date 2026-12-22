#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Pass the absolute path of an unpacked @zxing/library (0.23.0).
: "${1:?expected path of @zxing/library}"
esbuild reader.js --bundle --alias:@zxing/library="$1" --alias:ts-custom-error=./custom-error.js \
  --global-name=ParcelCode --format=iife --minify --outfile=reader.min.js
cp "$1/LICENSE" ZXing-LICENSE
