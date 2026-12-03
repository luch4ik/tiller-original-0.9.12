#!/usr/bin/env bash
# Build/export one native iOS release on a signing-capable Mac. No credentials
# are stored here; supply a team and a caller-owned Xcode export-options plist.
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo "BLOCKED: iOS archive requires macOS with Xcode." >&2; exit 2; }
for tool in xcodebuild xcodegen java; do
  command -v "$tool" >/dev/null || { echo "BLOCKED: missing $tool." >&2; exit 2; }
done
: "${APPLE_TEAM_ID:?Set APPLE_TEAM_ID to the authorized signing team}"
: "${IOS_EXPORT_OPTIONS_PLIST:?Set IOS_EXPORT_OPTIONS_PLIST to a valid Xcode export-options plist}"
[[ -r "$IOS_EXPORT_OPTIONS_PLIST" ]] || { echo "BLOCKED: export options are not readable." >&2; exit 2; }
IOS_EXPORT_OPTIONS_PLIST="$(cd "$(dirname "$IOS_EXPORT_OPTIONS_PLIST")" && pwd)/$(basename "$IOS_EXPORT_OPTIONS_PLIST")"
cd "$(dirname "$0")"
xcodegen generate
release_dir="$(mktemp -d "${TMPDIR:-/tmp}/tiller-ios-release.XXXXXX")"
xcodebuild -project iosApp.xcodeproj -scheme iosApp -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$release_dir/Tiller.xcarchive" \
  "DEVELOPMENT_TEAM=$APPLE_TEAM_ID" archive
xcodebuild -exportArchive -archivePath "$release_dir/Tiller.xcarchive" \
  -exportPath "$release_dir/export" -exportOptionsPlist "$IOS_EXPORT_OPTIONS_PLIST"
ipa_count=0
for ipa in "$release_dir"/export/*.ipa; do
  [[ -f "$ipa" ]] || continue
  ipa_count=$((ipa_count+1))
  shasum -a 256 "$ipa"
done
[[ "$ipa_count" -gt 0 ]] || { echo "FAILED: Xcode produced no IPA." >&2; exit 1; }
echo "Archive and export retained at $release_dir"
