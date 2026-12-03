#!/usr/bin/env bash
# No Apple account, signing certificate, or backend credential is needed here.
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo 'BLOCKED: building iOS requires macOS/Xcode; use the GitHub workflow.' >&2; exit 2; }
for tool in xcodebuild xcodegen java ditto; do
  command -v "$tool" >/dev/null || { echo "Missing build tool: $tool" >&2; exit 2; }
done
cd "$(dirname "$0")"
mkdir -p build/export
xcodegen generate
# Xcode's pre-build phase builds Kotlin and overrides the laptop's JVM temp path.
xcodebuild -project iosApp.xcodeproj -scheme iosApp \
  -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' \
  -derivedDataPath build/derived \
  CODE_SIGN_IDENTITY='' CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO \
  build 2>&1 | tee build/build.log
app='build/derived/Build/Products/Release-iphoneos/iosApp.app'
[[ -d "$app" ]] || { echo 'Xcode did not produce iosApp.app' >&2; exit 1; }
[[ -f "$app/PrivacyInfo.xcprivacy" ]] || { echo 'App privacy manifest is missing' >&2; exit 1; }
plutil -lint "$app/PrivacyInfo.xcprivacy"
frame_duration=$(/usr/libexec/PlistBuddy -c 'Print CADisableMinimumFrameDurationOnPhone' "$app/Info.plist")
[[ "$frame_duration" == true ]] || { echo 'Compose requires CADisableMinimumFrameDurationOnPhone=true' >&2; exit 1; }
executable=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Info.plist")
[[ -s "$app/$executable" ]] || { echo 'App executable is missing' >&2; exit 1; }
lipo "$app/$executable" -verify_arch arm64
# Fresh staging avoids stale Payload contents on repeated local builds.
stage=$(mktemp -d "$PWD/build/ipa-stage.XXXXXX")
mkdir "$stage/Payload"
ditto "$app" "$stage/Payload/iosApp.app"
ditto -c -k --norsrc "$stage" build/export/Tiller-unsigned.ipa
unzip -tq build/export/Tiller-unsigned.ipa
(cd build/export && shasum -a 256 Tiller-unsigned.ipa > Tiller-unsigned.ipa.sha256)
echo "Unsigned IPA: $PWD/build/export/Tiller-unsigned.ipa"
