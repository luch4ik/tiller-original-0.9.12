#!/usr/bin/env bash
# Run the Android Auto UI on the tiller-car emulator and capture it at head-unit geometries.
#
# Only Android Auto on a head unit can host the real car activity (TillerCarActivity), and the
# Desktop Head Unit gets no video from Android Auto 18.1 on this bench. This drives the QA-only
# CarPreviewActivity instead: the same Compose tree under SheetHost.Car, paired with the
# read-only mock helm (setup/car-mock-helm.mjs). Emulator only. docs/ops/ANDROID-AUTO.md,
# "Emulator preview".
#
#   1. build: cd mobile && ./gradlew :composeApp:assembleDebug -PtillerCandidate=true -PtillerCarPreview=true
#   2. boot:  emulator -avd tiller-car -no-window -no-audio -no-snapshot -gpu swiftshader_indirect
#   3. run:   mobile/ui-tests/car-preview.sh [out-dir]
#
# Safety: the gate is only ever ARMED (its first tap); the second tap is never sent, the gate
# picker is closed without a pick, and the mock refuses every actuation route anyway. The run
# fails if the mock saw any actuation request or the app crashed.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ADB="${ADB:-${ANDROID_HOME:-/home/example/android-sdk}/platform-tools/adb}"
SERIAL="${ANDROID_SERIAL:-emulator-5554}"
OUT="${1:-$ROOT/artifacts/l1128-aa/emulator}"
APK="${CAR_PREVIEW_APK:-$ROOT/mobile/composeApp/build/outputs/apk/debug/composeApp-debug.apk}"
PKG=online.luchik.helm.candidate
ACT=online.luchik.helm.preview.CarPreviewActivity
PORT="${CAR_MOCK_PORT:-4199}"
MAESTRO="${MAESTRO_BIN:-$HOME/.maestro/bin/maestro}"
A() { "$ADB" -s "$SERIAL" "$@"; }

# Never a phone: the serial must name an emulator, and the device must say it is one.
[[ "$SERIAL" == emulator-* ]] || { echo "refusing: $SERIAL is not an emulator serial" >&2; exit 2; }
[ "$(A shell getprop ro.kernel.qemu 2>/dev/null | tr -d '\r')" = 1 ] || { echo "refusing: $SERIAL does not report ro.kernel.qemu=1" >&2; exit 2; }
[ -f "$APK" ] || { echo "no preview APK at $APK — build it first (see header)" >&2; exit 2; }
mkdir -p "$OUT"

node "$HERE/setup/car-mock-helm.mjs" "$PORT" > "$OUT/mock-helm.log" 2>&1 &
MOCK=$!
cleanup() {
  kill "$MOCK" 2>/dev/null || true
  A shell wm size reset >/dev/null 2>&1 || true
  A shell wm density reset >/dev/null 2>&1 || true
}
trap cleanup EXIT
for _ in $(seq 1 20); do curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$PORT/api/session" && break; sleep 0.3; done

# Deterministic frames: no window/transition/animator animation (Tiller reads it as reduced motion).
for key in animator_duration_scale transition_animation_scale window_animation_scale; do A shell settings put global "$key" 0 </dev/null; done
# The preview hides the system bars like the car's projected surface; Android's one-time
# "Viewing full screen" hint would otherwise sit over the frames and take the Back key.
A shell settings put secure immersive_mode_confirmations confirmed </dev/null
A install -r -t "$APK" >/dev/null
# "Talk to Tiller" starts listening at once in the car; the phone grants Tiller the mic there.
A shell pm grant "$PKG" android.permission.RECORD_AUDIO </dev/null
A logcat -c -b crash || true

# --- finding nodes by content-desc prefix: uiautomator first, Maestro's hierarchy as fallback
dump() {
  local xml try
  for try in 1 2 3; do
    xml="$(A exec-out uiautomator dump --compressed /dev/tty 2>/dev/null || true)"
    if [[ "$xml" == *"<node"* ]]; then printf '%s' "$xml"; return 0; fi
    sleep 1
  done
  return 1
}
center_uiautomator() {
  dump | PREFIX="$1" python3 -c '
import html, os, re, sys
want = os.environ["PREFIX"]
for node in re.finditer(r"<node[^>]*>", sys.stdin.read()):
    n = node.group(0)
    labels = [html.unescape(m.group(1)) for m in re.finditer(r"(?:content-desc|text)=\"([^\"]*)\"", n)]
    if any(label.startswith(want) for label in labels):
        b = re.search(r"bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"", n)
        if b:
            l, t, r, bt = map(int, b.groups()); print((l + r) // 2, (t + bt) // 2); sys.exit(0)
sys.exit(1)'
}
center_maestro() {
  [ -x "$MAESTRO" ] || return 1
  JAVA_HOME="${JAVA_HOME:-$HOME/.local/jdks/jdk-21}" MAESTRO_CLI_NO_ANALYTICS=1 \
    "$MAESTRO" --platform android --udid "$SERIAL" hierarchy 2>/dev/null | PREFIX="$1" python3 -c '
import json, os, re, sys
want = os.environ["PREFIX"]
def walk(n):
    yield n
    for c in n.get("children") or []: yield from walk(c)
for n in walk(json.load(sys.stdin)):
    a = n.get("attributes") or {}
    if any((a.get(k) or "").startswith(want) for k in ("accessibilityText", "text")):
        b = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", a.get("bounds") or "")
        if b:
            l, t, r, bt = map(int, b.groups()); print((l + r) // 2, (t + bt) // 2); sys.exit(0)
sys.exit(1)'
}
center() { center_uiautomator "$1" || center_maestro "$1"; }
wait_for() { local i; for i in $(seq 1 "$2"); do center "$1" >/dev/null 2>&1 && return 0; sleep 1; done; echo "timed out waiting for '$1'" >&2; return 1; }
# Overlays keep the car home composed underneath, so "the home is back" means "the overlay is gone".
wait_gone() { local i; for i in $(seq 1 "$2"); do center_uiautomator "$1" >/dev/null 2>&1 || return 0; sleep 1; done; echo "'$1' is still on screen" >&2; return 1; }
tap() { local xy; xy="$(center "$1")" || { echo "no node '$1'" >&2; return 1; }; A shell input tap $xy; }
hold() { local xy; xy="$(center "$1")" || { echo "no node '$1'" >&2; return 1; }; set -- $xy; A shell input swipe "$1" "$2" "$1" "$2" 900; }
back() { A shell input keyevent KEYCODE_BACK; sleep 1; }
shot() { A exec-out screencap -p > "$OUT/$1.png"; echo "  $OUT/$1.png"; }
launch() {
  A shell am force-stop "$PKG"
  A shell am start -W -n "$PKG/$ACT" --es url "http://10.0.2.2:$PORT" | grep -q 'Status: ok' \
    || { echo "the car preview did not start" >&2; exit 3; }
  wait_for "Talk to Tiller." 60
  sleep 2
}

echo "== car home at head-unit geometries (size, density)"
# An array, not a heredoc: `adb shell` reads stdin and would swallow the remaining lines.
GEOMETRIES=(
  "800x480 160 hu-800x480-160dpi"
  "1280x720 240 hu-1280x720-240dpi"
  "1920x1080 320 hu-1920x1080-320dpi"
  "1920x720 240 hu-1920x720-240dpi"
)
for geometry in "${GEOMETRIES[@]}"; do
  read -r size dpi tag <<<"$geometry"
  A shell wm size "$size" </dev/null
  A shell wm density "$dpi" </dev/null
  launch
  shot "home-$tag"
done

echo "== interactions on the 800x480 head unit"
A shell wm size 800x480 </dev/null
A shell wm density 160 </dev/null
launch
tap "Gate."; sleep 1; shot "gate-armed-hu-800x480"   # armed only — never tapped a second time
sleep 5                                                # the arm lapses after 4 s
hold "Gate."; wait_for "Open which gate?" 10; sleep 1; shot "gate-picker-hu-800x480"
back; wait_gone "Open which gate?" 10                  # closed without a pick
tap "Lights."; wait_for "Your devices" 20; sleep 2; shot "lights-hu-800x480"
back; wait_gone "Your devices" 10
tap "Talk to Tiller."; wait_for "Voice conversation" 10; sleep 2; shot "voice-hu-800x480"   # listening at once
back; wait_gone "Voice conversation" 10                # closing the page stops the microphone
tap "Open threads"; sleep 2; shot "rail-open-hu-800x480"   # the folded rail still opens from the menu
tap "Open threads"; sleep 1

echo "== checks"
A logcat -d -b crash > "$OUT/crash.log" || true
if grep -q "$PKG" "$OUT/crash.log"; then echo "FAIL: the app crashed (see $OUT/crash.log)" >&2; exit 4; fi
if grep -E ' (POST|PUT|DELETE|PATCH) /api/(home|tuya/(command|ac|ir)|tv|ir|ac|actions|away/goodbye|scenes?)' "$OUT/mock-helm.log"; then
  echo "FAIL: the preview sent an actuation request (refused by the mock, but it must never be sent)" >&2; exit 5
fi
echo "   no crash; no actuation request; event-stream connects: $(grep -c ' GET /api/events' "$OUT/mock-helm.log")"
echo "done: $OUT"
