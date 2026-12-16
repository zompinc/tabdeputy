#!/usr/bin/env bash
# Publishes one Firefox build on addons.mozilla.org as a listed version, for
# the release workflow, and fetches the file Mozilla signed:
#
#   VERSION=0.3.0 scripts/sign-firefox.sh firefox
#
# Reads dist/tabdeputy-extension-$VERSION-<target>.zip, and writes
# out/tabdeputy-<target>-$VERSION.xpi and out/<target>-updates.json, the feed
# that copies installed before the add-on was listed (whose manifest still has
# an update_url) take their last update from. Later copies update from
# addons.mozilla.org. Needs WEB_EXT_API_KEY and WEB_EXT_API_SECRET (the AMO
# API credentials).
set -euo pipefail

target=$1
: "${VERSION:?}" "${GITHUB_REPOSITORY:?}"
[ -n "${WEB_EXT_API_KEY:-}" ] && [ -n "${WEB_EXT_API_SECRET:-}" ] || {
  echo "AMO_JWT_ISSUER and AMO_JWT_SECRET are not set"; exit 1; }

work=$(mktemp -d)
unzip -q "dist/tabdeputy-extension-$VERSION-$target.zip" -d "$work/source"
addon=$(jq -r '.browser_specific_settings.gecko.id' "$work/source/manifest.json")

# Mozilla signs a version only once, so a rerun, or a run that lost the
# signed file after uploading it, fetches what Mozilla signed.
if node scripts/amo-signed.mjs "$addon" "$VERSION" "$work/signed"; then
  echo "Mozilla had already signed $addon $VERSION."
else
  status=$?
  [ "$status" = 2 ] || exit "$status"
  # A listed version can wait for Mozilla's review, so web-ext only uploads
  # it, with the listing (used for the first listed version) and the source
  # Mozilla's reviewers build it from. amo-signed.mjs then waits for the
  # signed file; if review takes longer, rerun the job once it is signed. If
  # web-ext fails, check in the Developer Hub that the version has its source
  # before rerunning: a rerun only fetches what Mozilla has.
  git archive --format=zip -o "$work/source.zip" HEAD
  npx --yes web-ext@10.10.0 sign --channel listed --approval-timeout 0 \
    --amo-metadata docs/store/amo-metadata.json --upload-source-code "$work/source.zip" \
    --source-dir "$work/source" --artifacts-dir "$work/signed"
  node scripts/amo-signed.mjs "$addon" "$VERSION" "$work/signed"
fi
xpis=("$work"/signed/*.xpi)
[ "${#xpis[@]}" = 1 ] && [ -f "${xpis[0]}" ] || { echo "expected one signed .xpi"; ls "$work/signed"; exit 1; }

mkdir -p out
xpi="tabdeputy-$target-$VERSION.xpi"
cp "${xpis[0]}" "out/$xpi"
# Where copies installed before the add-on was listed look for a newer
# version (their manifest's update_url points at this file on the latest
# release). The version they get has no update_url, so from then on they
# update from addons.mozilla.org.
hash=$(sha256sum "out/$xpi" | cut -d' ' -f1)
url="https://github.com/$GITHUB_REPOSITORY/releases/download/v$VERSION/$xpi"
jq -n --arg id "$addon" --arg v "$VERSION" --arg url "$url" --arg hash "sha256:$hash" \
  '{addons: {($id): {updates: [{version: $v, update_link: $url, update_hash: $hash}]}}}' \
  > "out/$target-updates.json"
cat "out/$target-updates.json"
