#!/usr/bin/env bash
# Jank measurement: reset gfxinfo, drive real scroll gestures on the
# transcript, report the janky-frame percentage. First run after install
# includes shader warmup — trust the trend, not one number. Fails only
# above a generous 40% (regression guard, not a vanity metric).
#
# Exit codes are three-way on purpose: 0 pass, 1 a real jank regression (or a
# gesture that rendered nothing), 3 "could not measure" — no scrollable
# fixture, or too few frames for a percentage to mean anything. Reporting a
# missing fixture as a regression sends people hunting a defect that isn't
# there; reporting it as a pass is worse.
set -uo pipefail
SERIAL="${ANDROID_SERIAL:-$(adb devices | rg 'device$' | head -1 | cut -f1)}"
[ -n "$SERIAL" ] || { echo "no adb device"; exit 2; }
PKG="${TILLER_PACKAGE:-online.luchik.helm}"
ACTIVITY="${TILLER_ACTIVITY:-online.luchik.helm.MainActivity}"
A() { adb -s "$SERIAL" "$@"; }

. "$(cd "$(dirname "$0")" && pwd)/_fixture.sh"

A shell am force-stop "$PKG"
A shell am start -W -n "$PKG/$ACTIVITY" >/dev/null 2>&1
sleep 6

# The force-stop above lands on an EMPTY transcript with nothing scrollable, so
# the flings below would render a couple of overscroll frames and this script
# would report a percentage over a 2-frame sample. Open a real thread first,
# then assert the precondition — a measurement that cannot happen is reported
# as exactly that (exit 3), never as a jank regression (exit 1).
open_thread || true
scrollables=$(scrollable_count)
if [ "${scrollables:-0}" -eq 0 ]; then
  echo "NO SCROLLABLE NODE — the transcript has nothing to throw."
  echo "jank: CANNOT MEASURE (fixture, not a regression)"
  exit 3
fi
echo "fixture: $scrollables scrollable node(s)"

A shell dumpsys gfxinfo "$PKG" reset >/dev/null

# 8 alternating flings over the transcript area
for i in 1 2 3 4; do
  A shell input swipe 540 1600 540 500 150
  sleep 1
  A shell input swipe 540 500 540 1600 150
  sleep 1
done
sleep 2

A shell dumpsys gfxinfo "$PKG" | python3 -c "
import re, sys
txt = sys.stdin.read()
total = re.search(r'Total frames rendered: (\d+)', txt)
janky = re.search(r'Janky frames: (\d+) \(([\d.]+)%\)', txt)
p95 = re.search(r'95th percentile: (\d+)ms', txt)
if not (total and janky):
    print('gfxinfo gave no frame stats'); sys.exit(1)
# Zero frames parses perfectly well and yields 0% janky, which used to exit 0
# and bank a green for a session that rendered nothing at all. An empty frame
# table is a failed measurement, never a pass.
frames = int(total.group(1))
if frames == 0:
    print('NO FRAMES RENDERED — the app drew nothing; this measured nothing')
    sys.exit(1)
pct = float(janky.group(2))
print(f'frames={frames} janky={janky.group(1)} ({pct}%) p95={p95.group(1) if p95 else \"?\"}ms')
# A percentage over a handful of frames is noise, not a measurement: one janky
# frame out of two reads as 50% and would trip the tripwire on nothing at all.
if frames < 20:
    print(f'only {frames} frames — too small a sample to call jank either way')
    sys.exit(3)
sys.exit(1 if pct > 40.0 else 0)
"
rc=$?
case $rc in
  0) echo "jank: PASS" ;;
  3) echo "jank: CANNOT MEASURE (fixture, not a regression)" ;;
  *) echo "jank: FAIL" ;;
esac
exit $rc
