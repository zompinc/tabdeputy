#!/bin/sh
# Wraps the Safari build of the extension (artifacts/extension/safari, from
# scripts/build-extension.mts) in the macOS app Safari needs, with Xcode's
# safari-web-extension-converter, and builds it ad-hoc signed into
# artifacts/safari/tabdeputy.app: enough for Safari with Develop > Allow
# Unsigned Extensions, not for anyone else's Mac. Universal, so it runs on
# Intel and Apple silicon, and for macOS 12 and later, where Safari 17 runs;
# Xcode would otherwise require the macOS it was built on. The generated Xcode
# project is not kept.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
work="$root/artifacts/safari-project"
out="$root/artifacts/safari"
# The version scripts/build-extension.mts stamped from git, for the app too.
version=$(node -p "require('$root/artifacts/extension/safari/manifest.json').version")
rm -rf "$work" "$out"
mkdir -p "$work" "$out"
xcrun safari-web-extension-converter "$root/artifacts/extension/safari" \
  --project-location "$work" --app-name tabdeputy \
  --bundle-identifier com.zomp.tabdeputy --macos-only --copy-resources \
  --no-open --no-prompt --force
xcodebuild -project "$work/tabdeputy/tabdeputy.xcodeproj" -scheme tabdeputy \
  -configuration Release -derivedDataPath "$work/derived" \
  ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO MACOSX_DEPLOYMENT_TARGET=12.0 \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$version" \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= \
  build
cp -R "$work/derived/Build/Products/Release/tabdeputy.app" "$out/"
echo "safari: $out/tabdeputy.app"
