#!/usr/bin/env bash
# Lifecycle matrix: the two classic Android state-killers.
#   1. rotation (activity recreate with live composition)
#   2. process death while backgrounded (restore from saved state)
# Assert: activity comes back resumed each time, crash buffer stays silent.
set -uo pipefail
SERIAL="${ANDROID_SERIAL:-$(adb devices | rg 'device$' | head -1 | cut -f1)}"
[ -n "$SERIAL" ] || { echo "no adb device"; exit 2; }
PKG="${TILLER_PACKAGE:-online.luchik.helm}"
ACTIVITY="${TILLER_ACTIVITY:-online.luchik.helm.MainActivity}"
A() { adb -s "$SERIAL" "$@"; }

fails=0
check() { # name, condition-exit-code
  if [ "$2" -eq 0 ]; then echo "PASS  $1"; else echo "FAIL  $1"; fails=$((fails+1)); fi
}
resumed() { A shell dumpsys activity activities 2>/dev/null | rg -q "topResumedActivity.*$PKG"; }

A logcat -c -b crash
A shell am force-stop "$PKG"
A shell am start -W -n "$PKG/$ACTIVITY" >/dev/null 2>&1
sleep 6
resumed; check "cold launch resumed" $?

# rotation — hold auto-rotate off, force landscape then portrait, then
# put BOTH settings back exactly as found (a "null" read means unset —
# restore to a sane default rather than writing the string "null")
auto=$(A shell settings get system accelerometer_rotation | tr -d '\r')
rot=$(A shell settings get system user_rotation | tr -d '\r')
case "$auto" in 0|1) ;; *) auto=1 ;; esac
case "$rot" in 0|1|2|3) ;; *) rot=0 ;; esac
A shell settings put system accelerometer_rotation 0
A shell settings put system user_rotation 1
sleep 3
resumed; check "landscape recreate resumed" $?
A shell settings put system user_rotation 0
sleep 3
resumed; check "portrait return resumed" $?
A shell settings put system user_rotation "$rot"
A shell settings put system accelerometer_rotation "$auto"

# process death — background the task, kill the process, relaunch restores
A shell input keyevent 3
sleep 2
A shell am kill "$PKG"
sleep 2
alive=$(A shell pidof "$PKG" | tr -d '\r')
check "process killed while backgrounded" $([ -z "$alive" ]; echo $?)
A shell am start -W -n "$PKG/$ACTIVITY" >/dev/null 2>&1
sleep 5
if [ -z "$alive" ]; then
  resumed; check "activity resumed after confirmed process death (content restoration unverified)" $?
else
  echo "NOT EXERCISED  process-death restoration: am kill left the process alive"
  resumed; check "background/foreground return resumed (not process-death proof)" $?
fi

crashes=$(A logcat -d -b crash | rg -c "$PKG" || true)
check "crash buffer silent (${crashes:-0} lines)" $([ "${crashes:-0}" -eq 0 ]; echo $?)

echo "lifecycle: $fails failure(s)"
exit "$fails"
