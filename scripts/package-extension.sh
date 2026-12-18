#!/usr/bin/env bash
# Build a Chrome Web Store uploadable zip from extension/.
# Usage: ./scripts/package-extension.sh
set -euo pipefail

cd "$(dirname "$0")/.."

version="$(python3 -c "import json; print(json.load(open('extension/manifest.json'))['version'])")"
out_dir="dist"
zip_name="amazon-to-everydollar-${version}.zip"
out="${out_dir}/${zip_name}"

rm -rf "${out_dir}"
mkdir -p "${out_dir}"

# Zip the contents of extension/ so manifest.json sits at the zip root.
(cd extension && zip -qr "../${out}" . -x '.*' -x '*/.*')

echo "Built ${out}"
echo "Upload this file in the Chrome Web Store Developer Dashboard."
