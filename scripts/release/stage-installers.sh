#!/usr/bin/env bash
# Copies one target's installers and updater signatures into an output folder, using the names
# GitHub gives release assets (spaces become dots). The macOS updater archives get the CPU
# architecture in their name, because both Apple targets produce "DB MCP.app.tar.gz".
#
# Usage: stage-installers.sh <bundle-dir> <rust-target> <out-dir>
set -euo pipefail

bundle_dir="$1"
target="$2"
out_dir="$3"

case "$target" in
  aarch64-apple-darwin) arch="aarch64" ;;
  x86_64-apple-darwin) arch="x64" ;;
  *) arch="" ;;
esac

mkdir -p "$out_dir"
staged=0
while IFS= read -r -d '' file; do
  name="$(basename "$file")"
  if [ -n "$arch" ]; then
    name="${name/"DB MCP.app"/"DB MCP_${arch}.app"}"
  fi
  name="${name// /.}"
  cp "$file" "$out_dir/$name"
  echo "staged $name"
  staged=$((staged + 1))
done < <(find "$bundle_dir" -maxdepth 2 -type f \( \
  -name '*.dmg' -o -name '*.app.tar.gz' -o -name '*.app.tar.gz.sig' \
  -o -name '*-setup.exe' -o -name '*-setup.exe.sig' \
  -o -name '*.msi' -o -name '*.msi.sig' \
  -o -name '*.AppImage' -o -name '*.AppImage.sig' \
  -o -name '*.deb' -o -name '*.deb.sig' -o -name '*.rpm' -o -name '*.rpm.sig' \) -print0)

if [ "$staged" -eq 0 ]; then
  echo "No installers found under $bundle_dir" >&2
  exit 1
fi
