#!/usr/bin/env bash
# Has Mozilla sign one Firefox build for the release workflow, and writes the
# update feed its manifest's update_url points at:
#
#   VERSION=0.3.0 scripts/sign-firefox.sh firefox|firefox-android
#
# Reads dist/tabhand-extension-$VERSION-<target>.zip, and writes
# out/tabhand-<target>-$VERSION.xpi and out/<target>-updates.json. Needs
# WEB_EXT_API_KEY and WEB_EXT_API_SECRET (the AMO API credentials).
set -euo pipefail

target=$1
: "${VERSION:?}" "${GITHUB_REPOSITORY:?}"
[ -n "${WEB_EXT_API_KEY:-}" ] && [ -n "${WEB_EXT_API_SECRET:-}" ] || {
  echo "AMO_JWT_ISSUER and AMO_JWT_SECRET are not set"; exit 1; }

work=$(mktemp -d)
unzip -q "dist/tabhand-extension-$VERSION-$target.zip" -d "$work/source"
addon=$(jq -r '.browser_specific_settings.gecko.id' "$work/source/manifest.json")

# Mozilla signs a version only once, so a rerun, or a run that lost the
# signed file after uploading it, fetches what Mozilla signed.
if node scripts/amo-signed.mjs "$addon" "$VERSION" "$work/signed"; then
  echo "Mozilla had already signed $addon $VERSION."
else
  status=$?
  [ "$status" = 2 ] || exit "$status"
  npx --yes web-ext@10.10.0 sign --channel unlisted --source-dir "$work/source" --artifacts-dir "$work/signed" ||
    node scripts/amo-signed.mjs "$addon" "$VERSION" "$work/signed"
fi
xpis=("$work"/signed/*.xpi)
[ "${#xpis[@]}" = 1 ] && [ -f "${xpis[0]}" ] || { echo "expected one signed .xpi"; ls "$work/signed"; exit 1; }

mkdir -p out
xpi="tabhand-$target-$VERSION.xpi"
cp "${xpis[0]}" "out/$xpi"
# Where installed copies look for a newer version (the manifest's update_url
# points at this file on the latest release).
hash=$(sha256sum "out/$xpi" | cut -d' ' -f1)
url="https://github.com/$GITHUB_REPOSITORY/releases/download/v$VERSION/$xpi"
jq -n --arg id "$addon" --arg v "$VERSION" --arg url "$url" --arg hash "sha256:$hash" \
  '{addons: {($id): {updates: [{version: $v, update_link: $url, update_hash: $hash}]}}}' \
  > "out/$target-updates.json"
cat "out/$target-updates.json"
