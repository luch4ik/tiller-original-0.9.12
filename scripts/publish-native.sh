#!/usr/bin/env bash
# Explicit native publish: one already-signed APK -> the live local release's
# dist/ and the VPS current release's dist/, under the deployment lock.
#
# This script builds nothing (Gradle runs on ue-g6; sign locally) and never
# touches web/server code or services. It refuses anything that would break
# in-place updates on installed phones: unsigned/invalid signatures, a signer
# certificate that differs from the published APKs', a different package name,
# or a versionCode that is not strictly greater than the published one.
#
# Two channels, each its own APK + manifest pair (server/src/nativeFeed.ts):
#   phone  tiller-native.{apk,json}       plain build; every ordinary install polls it
#   auto   tiller-native-auto.{apk,json}  Android Auto build (-PtillerAndroidAuto=true);
#                                          only Android Auto installs poll it
# The channel is read from the APK itself (manifest meta-data
# online.luchik.helm.channel, set only by the Android Auto build), so a build can
# never land in the other channel's feed. --channel only asserts it.
# docs/ops/ANDROID-AUTO.md has the Android Auto side.
#
#   scripts/publish-native.sh [--channel phone|auto] [--dry-run] <signed.apk> [mapping.txt]
#
# --dry-run runs every check and prints what would be published, then stops.
# The optional R8 mapping.txt is archived as <state>/mappings/<versionCode>-mapping.txt
# (never public) so crash traces from this build can be retraced later.
set -euo pipefail

usage() { echo "usage: scripts/publish-native.sh [--channel phone|auto] [--dry-run] <signed.apk> [mapping.txt]" >&2; exit 2; }
WANT_CHANNEL=""; DRY_RUN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --channel) [ "$#" -ge 2 ] || usage; WANT_CHANNEL="$2"; shift 2 ;;
    --channel=*) WANT_CHANNEL="${1#--channel=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --) shift; break ;;
    -*) usage ;;
    *) break ;;
  esac
done
case "$WANT_CHANNEL" in ""|phone|auto) ;; *) echo "unknown channel: $WANT_CHANNEL (phone or auto)" >&2; exit 2 ;; esac
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
APK="$1"; MAPPING="${2:-}"
[ -f "$APK" ] || { echo "not a file: $APK" >&2; exit 2; }
[ -z "$MAPPING" ] || [ -f "$MAPPING" ] || { echo "not a file: $MAPPING" >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK="${ANDROID_HOME:-/home/example/android-sdk}"
STATE="$HOME/.local/state/tiller-deploy"
DIST="$STATE/current/dist"
LOCK="$STATE/lock"
# The VPS host is the shared-release registry's host (docs/ops/workspaces.json).
REMOTE_DIST="/opt/tiller-releases/current/dist"
PUBLIC_URL="${TILLER_PUBLIC_URL:-https://tiller.example.invalid}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o ControlMaster=no -o ControlPath=none)

# Newest build-tools that has both tools.
APKSIGNER="$(ls -1 "$SDK"/build-tools/*/apksigner 2>/dev/null | sort -V | tail -1 || true)"
AAPT2="$(ls -1 "$SDK"/build-tools/*/aapt2 2>/dev/null | sort -V | tail -1 || true)"
[ -n "$APKSIGNER" ] && [ -x "$APKSIGNER" ] && [ -n "$AAPT2" ] && [ -x "$AAPT2" ] \
  || { echo "apksigner/aapt2 not found under $SDK/build-tools (set ANDROID_HOME)" >&2; exit 2; }

PHONE_JSON="$DIST/tiller-native.json"
PHONE_APK="$DIST/tiller-native.apk"
AUTO_JSON="$DIST/tiller-native-auto.json"
AUTO_APK="$DIST/tiller-native-auto.apk"
[ -f "$PHONE_JSON" ] || { echo "no $PHONE_JSON: the shared release is not installed here; nothing to compare against" >&2; exit 2; }
# Every published APK, whichever channel: all of them carry the one release identity.
PUBLISHED=()
for f in "$PHONE_APK" "$AUTO_APK"; do [ -f "$f" ] && PUBLISHED+=("$f"); done

echo "== 1/6 verify signature"
"$APKSIGNER" verify "$APK" || { echo "refusing: APK signature does not verify" >&2; exit 3; }
signer_digest() {
  local certificates
  certificates="$("$APKSIGNER" verify --print-certs "$1" | sed -nE 's/^(Signer #[0-9]+ |V[1-4](\.[0-9]+)? Signer: )certificate SHA-256 digest: ([0-9a-fA-F]{64})[[:space:]]*$/\3/p' | tr 'A-F' 'a-f' | sort -u)" || return 1
  [ -n "$certificates" ] && [[ "$certificates" != *$'\n'* ]] || return 1
  printf '%s\n' "$certificates"
}
NEW_CERT="$(signer_digest "$APK" || true)"
[ -n "$NEW_CERT" ] || { echo "refusing: could not read the signer certificate" >&2; exit 3; }
for published in ${PUBLISHED[@]+"${PUBLISHED[@]}"}; do
  OLD_CERT="$(signer_digest "$published" || true)"
  [ -n "$OLD_CERT" ] || { echo "refusing: could not read the published APK's signer certificate ($(basename "$published"))" >&2; exit 3; }
  if [ "$OLD_CERT" != "$NEW_CERT" ]; then
    echo "refusing: signer certificate differs from the published APK $(basename "$published") (installed phones could not update in place)" >&2
    echo "  published $OLD_CERT" >&2; echo "  candidate $NEW_CERT" >&2; exit 3
  fi
done
echo "   signature OK, signer cert sha256 $NEW_CERT"

echo "== 2/6 read package / versionCode / versionName / channel"
BADGING="$("$AAPT2" dump badging "$APK" | sed -n '1p')"
PKG="$(sed -nE "s/^package: name='([^']+)'.*/\1/p" <<<"$BADGING")"
CODE="$(sed -nE "s/.*versionCode='([0-9]+)'.*/\1/p" <<<"$BADGING")"
NAME="$(sed -nE "s/.*versionName='([^']*)'.*/\1/p" <<<"$BADGING")"
[ -n "$PKG" ] && [ -n "$CODE" ] && [ -n "$NAME" ] || { echo "refusing: aapt2 badging unreadable: $BADGING" >&2; exit 3; }
# channel: the meta-data marker; consistency: the Android Auto projection entry
# point (com.google.android.gms.car.application) exists exactly when the marker says auto.
CHANNEL_CHECK="$("$AAPT2" dump xmltree --file AndroidManifest.xml "$APK" | python3 -c '
import re, sys
CHANNEL_KEY = "online.luchik.helm.channel"
CAR_KEY = "com.google.android.gms.car.application"
element, attrs, metas = None, {}, []
def close():
    if element == "meta-data": metas.append((attrs.get("name"), attrs.get("value")))
for line in sys.stdin:
    e = re.match(r"\s*E: (\S+)", line)
    if e:
        close(); element, attrs = e.group(1), {}
        continue
    a = re.match(r"\s*A: (?:http://schemas.android.com/apk/res/android:)?(\w+)(?:\(0x[0-9a-f]+\))?=\"([^\"]*)\"", line)
    if a: attrs[a.group(1)] = a.group(2)
close()
markers = [value for name, value in metas if name == CHANNEL_KEY]
car = any(name == CAR_KEY for name, _ in metas)
marker = markers[0] if markers else None
if len(markers) > 1: print("error several channel markers"); sys.exit()
if marker not in (None, "auto"): print("error unknown channel marker %r" % marker); sys.exit()
if marker == "auto" and not car: print("error channel marker says auto but the APK has no Android Auto entry point"); sys.exit()
if marker is None and car: print("error Android Auto build without the channel marker (built before the channel split?): rebuild it with -PtillerAndroidAuto=true from current source"); sys.exit()
print("ok " + ("auto" if marker == "auto" else "phone"))
')" || CHANNEL_CHECK="error could not read the APK manifest"
case "$CHANNEL_CHECK" in
  "ok phone"|"ok auto") CHANNEL="${CHANNEL_CHECK#ok }" ;;
  *) echo "refusing: ${CHANNEL_CHECK#error }" >&2; exit 3 ;;
esac
if [ -n "$WANT_CHANNEL" ] && [ "$WANT_CHANNEL" != "$CHANNEL" ]; then
  echo "refusing: the APK belongs to the $CHANNEL channel but --channel $WANT_CHANNEL was asked for" >&2; exit 3
fi
if [ "$CHANNEL" = auto ]; then
  FEED_JSON="$AUTO_JSON"; FEED_APK_NAME="tiller-native-auto.apk"; FEED_JSON_NAME="tiller-native-auto.json"
else
  FEED_JSON="$PHONE_JSON"; FEED_APK_NAME="tiller-native.apk"; FEED_JSON_NAME="tiller-native.json"
fi
CURRENT_JSON="$DIST/$FEED_JSON_NAME"
CURRENT_APK="$DIST/$FEED_APK_NAME"
# The first auto publish has no feed yet: anything newer than nothing.
if [ -f "$FEED_JSON" ]; then
  PREV_CODE="$(python3 -c 'import json,sys; print(int(json.load(open(sys.argv[1]))["versionCode"]))' "$FEED_JSON")"
  PREV_NAME="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("versionName",""))' "$FEED_JSON")"
else
  PREV_CODE=0; PREV_NAME="(none)"
fi
for published in ${PUBLISHED[@]+"${PUBLISHED[@]}"}; do
  PREV_PKG="$("$AAPT2" dump badging "$published" | sed -n '1p' | sed -nE "s/^package: name='([^']+)'.*/\1/p")"
  [ -n "$PREV_PKG" ] || { echo "refusing: could not read the published APK's package name ($(basename "$published"))" >&2; exit 3; }
  [ "$PREV_PKG" = "$PKG" ] || { echo "refusing: package $PKG differs from published $PREV_PKG" >&2; exit 3; }
done
[ "$CODE" -gt "$PREV_CODE" ] || { echo "refusing: versionCode $CODE is not greater than the published $PREV_CODE" >&2; exit 3; }
echo "   channel $CHANNEL: $PKG $PREV_NAME ($PREV_CODE) -> $NAME ($CODE)"

SHA="$(sha256sum "$APK" | cut -c1-64)"
SIZE="$(stat -c %s "$APK")"
MANIFEST="$(python3 -c 'import json,sys; print(json.dumps({"versionCode":int(sys.argv[1]),"versionName":sys.argv[2],"sha256":sys.argv[3],"size":int(sys.argv[4]),"channel":sys.argv[5]},separators=(",",":")))' "$CODE" "$NAME" "$SHA" "$SIZE" "$CHANNEL")"

if [ "$DRY_RUN" = 1 ]; then
  echo "DRY RUN: would publish $FEED_APK_NAME + $FEED_JSON_NAME = $MANIFEST"
  exit 0
fi
REMOTE_HOST="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["host"])' "$ROOT/docs/ops/workspaces.json")"

echo "== 3/6 publish locally under $LOCK (APK first, then the manifest that points at it)"
exec 9>"$LOCK"
flock -n 9 || { echo "another publisher holds $LOCK (shared release in progress?); retry later" >&2; exit 4; }
TMP_APK="$DIST/$FEED_APK_NAME.tmp.$$"; TMP_JSON="$DIST/$FEED_JSON_NAME.tmp.$$"
trap 'rm -f "$TMP_APK" "$TMP_JSON"' EXIT
cp "$APK" "$TMP_APK"; chmod 644 "$TMP_APK"
printf '%s\n' "$MANIFEST" >"$TMP_JSON"; chmod 644 "$TMP_JSON"
[ "$(sha256sum "$TMP_APK" | cut -c1-64)" = "$SHA" ] || { echo "local copy corrupted" >&2; exit 5; }
mv -f "$TMP_APK" "$CURRENT_APK"
mv -f "$TMP_JSON" "$CURRENT_JSON"
echo "   $CURRENT_APK ($SIZE bytes) and $CURRENT_JSON written atomically"
if [ -n "$MAPPING" ]; then
  mkdir -p "$STATE/mappings"; cp "$MAPPING" "$STATE/mappings/$CODE-mapping.txt"
  echo "   R8 mapping archived at $STATE/mappings/$CODE-mapping.txt"
fi

echo "== 4/6 mirror to $REMOTE_HOST:$REMOTE_DIST (scp to .next, then mv; APK before manifest)"
scp -q "${SSH_OPTS[@]}" "$CURRENT_APK" "$REMOTE_HOST:$REMOTE_DIST/$FEED_APK_NAME.next"
scp -q "${SSH_OPTS[@]}" "$CURRENT_JSON" "$REMOTE_HOST:$REMOTE_DIST/$FEED_JSON_NAME.next"
ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "set -e; cd $REMOTE_DIST
  [ \"\$(sha256sum $FEED_APK_NAME.next | cut -c1-64)\" = '$SHA' ] || { echo 'remote copy corrupted' >&2; rm -f $FEED_APK_NAME.next $FEED_JSON_NAME.next; exit 5; }
  chmod 644 $FEED_APK_NAME.next $FEED_JSON_NAME.next
  mv -f $FEED_APK_NAME.next $FEED_APK_NAME
  mv -f $FEED_JSON_NAME.next $FEED_JSON_NAME"
echo "   remote files replaced"

echo "== 5/6 verify the public feed $PUBLIC_URL/$FEED_JSON_NAME"
GOT=""
for attempt in 1 2 3 4 5 6; do
  GOT="$(curl -fsS --max-time 10 -H 'Cache-Control: no-cache' "$PUBLIC_URL/$FEED_JSON_NAME" | python3 -c 'import json,sys; print(json.load(sys.stdin)["versionCode"])' 2>/dev/null || true)"
  [ "$GOT" = "$CODE" ] && break
  sleep 2
done
[ "$GOT" = "$CODE" ] || { echo "public feed still reports versionCode '${GOT:-unreadable}' (expected $CODE): both copies were written; check the tunnel/Caddy path" >&2; exit 6; }
echo "   public feed serves versionCode $CODE"

echo "== 6/6 done"
echo "PUBLISHED $CHANNEL channel: $PKG $NAME versionCode $CODE (was $PREV_CODE) sha256 $SHA size $SIZE"
echo "  local : $CURRENT_APK, $CURRENT_JSON"
echo "  remote: $REMOTE_HOST:$REMOTE_DIST/$FEED_APK_NAME, $FEED_JSON_NAME"
echo "  public: $PUBLIC_URL/$FEED_JSON_NAME -> $CODE"
echo "  The next shared release carries these files forward unchanged (deploy-shared.mjs)."
