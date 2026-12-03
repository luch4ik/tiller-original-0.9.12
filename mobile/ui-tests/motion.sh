#!/usr/bin/env bash
# Per-animation frame profiling: reset gfxinfo around ONE interaction at a
# time so the summary covers exactly that animation's frames. Reports
# frames/janky%/p90 per interaction; fails past a generous 50% (regression
# tripwire — short bursts make percentages noisy).
#
# An interaction that renders NO frames is a failure, not a pass: it means the
# gesture never landed, so the probe covered nothing. This script used to exit
# 0 on it and silently bank a green. (jank.sh had the same hole, found
# 2026-09-04: it only guarded a MISSING stats table, so a real
# `Total frames rendered: 0` parsed to 0% janky and passed. Both fixed.)
set -uo pipefail
SERIAL="${ANDROID_SERIAL:-$(adb devices | rg 'device$' | head -1 | cut -f1)}"
[ -n "$SERIAL" ] || { echo "no adb device"; exit 2; }
PKG="${TILLER_PACKAGE:-online.luchik.helm}"
ACTIVITY="${TILLER_ACTIVITY:-online.luchik.helm.MainActivity}"
A() { adb -s "$SERIAL" "$@"; }

DUMP_DIR="${MOTION_OUT:-$(cd "$(dirname "$0")" && pwd)/out/motion-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$DUMP_DIR"

# dump / center / open_thread / scrollable_count — shared with jank.sh, which
# needs the identical transcript fixture.
. "$(cd "$(dirname "$0")" && pwd)/_fixture.sh"

# center(), but a miss is loud and keeps the dump. Without this a failed
# lookup just short-circuits an && chain and the script sails on pressing
# nothing — which is how the composer probe came to type into no field at all.
need() { # label, slug -> "x y" on stdout
  local coords
  if coords=$(center "$1"); then
    printf '%s' "$coords"
    return 0
  fi
  dump > "$DUMP_DIR/missing-$2.xml" 2>/dev/null || true
  echo "  ! node not found: '$1' — dump: $DUMP_DIR/missing-$2.xml" >&2
  return 1
}

measure() { # label; the gesture has already run
  A shell dumpsys gfxinfo "$PKG" | python3 -c "
import re, sys
txt = sys.stdin.read()
total = re.search(r'Total frames rendered: (\d+)', txt)
janky = re.search(r'Janky frames: (\d+) \(([\d.]+)%\)', txt)
p90 = re.search(r'90th percentile: (\d+)ms', txt)
if not (total and janky) or int(total.group(1)) == 0:
    print('$1: NO FRAMES RENDERED — the gesture never landed, nothing was measured')
    sys.exit(3)
pct = float(janky.group(2))
print(f'$1: frames={total.group(1)} janky={janky.group(1)} ({pct}%) p90={p90.group(1) if p90 else \"?\"}ms')
sys.exit(2 if pct > 50.0 else 0)
"
}

fails=0
unmeasured=0
jankfails=0
score() { # exit code from measure()
  case "$1" in
    0) ;;
    2) jankfails=$((jankfails + 1)); fails=$((fails + 1)) ;;
    3) unmeasured=$((unmeasured + 1)); fails=$((fails + 1)) ;;
    *) fails=$((fails + 1)) ;;   # the probe never got far enough to measure
  esac
}

# Is our app still the resumed activity? A stray BACK exits to the launcher,
# after which every later probe measures zero frames and finds no nodes — the
# original "no frames measured" report was this, not a motion defect.
foreground() {
  A shell dumpsys activity activities 2>/dev/null | rg -q "topResumedActivity.*$PKG"
}

# BACK is only safe when something is actually open to consume it. Fired on a
# bare chat screen it backs out of the app.
back_if_open() { # content-desc that proves an overlay is up
  if center "$1" >/dev/null; then
    A shell input keyevent 4
  else
    echo "  ! nothing to close ('$1' absent) — BACK withheld, it would exit the app" >&2
    return 1
  fi
}

probe() { # label, gesture-command...
  local label="$1"; shift
  if ! foreground; then
    echo "$label: app is not foreground — a previous step left it"
    score 1
    return
  fi
  A shell dumpsys gfxinfo "$PKG" reset >/dev/null
  "$@"
  sleep 1.4   # let the spring settle so its frames are in the window
  if ! foreground; then
    echo "$label: this gesture backed the app out of the foreground"
    score 1
    return
  fi
  measure "$label"
  score $?
}

A shell am force-stop "$PKG"
A shell am start -W -n "$PKG/$ACTIVITY" >/dev/null 2>&1
sleep 7

menu=$(center "Open threads") || { echo "no 'Open threads' node"; exit 2; }
gear=$(center "Settings") || { echo "no 'Settings' node"; exit 2; }

probe "drawer open"    A shell input tap $menu
probe "drawer close"   back_if_open "Close navigation menu"
probe "settings open"  A shell input tap $gear
probe "settings close" back_if_open "Close sheet"
# A fresh launch has an empty transcript and NO scrollable node, so flinging
# it renders nothing and the probe correctly reports zero frames — a fixture
# gap, not a motion defect. Open a real thread first so there is content to
# throw. If none can be opened, the flings still run and still fail loudly.
open_thread || true
# Assert the precondition instead of measuring nothing and calling it a defect.
# A fling can only render frames if something is actually scrollable; a short
# transcript yields a handful of overscroll frames at best.
scrollables=$(scrollable_count)
if [ "${scrollables:-0}" -gt 0 ]; then
  echo "fling fixture: $scrollables scrollable node(s) — flings have content to throw"
else
  echo "fling fixture: NO scrollable node on screen; the fling probes below" >&2
  echo "  cannot render frames and their result says nothing about motion." >&2
fi

probe "fling up"       A shell input swipe 540 1600 540 500 150
probe "fling down"     A shell input swipe 540 500 540 1600 150

# streaming turn: term deltas invalidate rows while the wheel spins.
# `!cmd` is the threadless inline shell — no engine tokens, runs `seq`
# on the helm host, and a fresh thread keeps owner transcripts clean.
# The six probes above leave the app wherever the last gesture put it — in
# practice, drawer open. The composer only exists on the chat screen, so get
# back there before looking for it instead of blaming the send button.
ensure_chat() {
  local try
  for try in 1 2 3; do
    if center "Message" >/dev/null; then return 0; fi
    if center "Close navigation menu" >/dev/null; then
      A shell input keyevent 4          # drawer
    else
      A shell input swipe 540 280 540 2100 260   # sheet handle down
    fi
    sleep 1.2
  done
  center "Message" >/dev/null
}

turn_stream() {
  local plus msg send="" label
  if ! ensure_chat; then
    dump > "$DUMP_DIR/missing-chat.xml" 2>/dev/null || true
    echo "turn stream: could not get back to the chat screen"
    echo "  dump: $DUMP_DIR/missing-chat.xml"
    return 1
  fi
  plus=$(need "New thread" new-thread) || return 1
  A shell input tap $plus
  sleep 2
  msg=$(need "Message" composer) || return 1
  A shell input tap $msg
  sleep 1
  A shell input text '!seq%s1%s120'
  sleep 1

  # The composer's action button is state-dependent (ChatScreen.kt, the
  # `ComposerAction` when-chain): a plain draft gives "Send message", a
  # read-only thread holding a live terminal gives "Send now to live
  # terminal", a read-only thread without one gives "Queue message". Any of
  # those is a real send. "Record voice" is the empty-composer mic and means
  # the draft never landed — never tap it, it starts recording.
  for label in "Send message" "Send now to live terminal" "Queue message"; do
    if send=$(center "$label"); then
      echo "turn stream: composer action is '$label'"
      break
    fi
    send=""
  done
  if [ -z "$send" ]; then
    dump > "$DUMP_DIR/missing-send.xml" 2>/dev/null || true
    if center "Record voice" >/dev/null; then
      echo "turn stream: composer still shows 'Record voice' — the draft never landed"
    else
      echo "turn stream: no composer action button on screen"
    fi
    echo "  dump: $DUMP_DIR/missing-send.xml"
    return 1
  fi

  A shell dumpsys gfxinfo "$PKG" reset >/dev/null
  A shell input tap $send
  sleep 5   # cover the stream + settle + proof-line fold
  measure "turn stream"
}
turn_stream
score $?

if [ "$fails" -eq 0 ]; then
  echo "motion: every interaction measured, none above the jank tripwire"
else
  why=""
  [ "$jankfails" -gt 0 ] && why="$jankfails above the jank tripwire"
  [ "$unmeasured" -gt 0 ] && why="${why:+$why; }$unmeasured rendered no frames"
  setup=$((fails - jankfails - unmeasured))
  [ "$setup" -gt 0 ] && why="${why:+$why; }$setup never ran"
  echo "motion: $fails failure(s) — $why"
fi
exit "$fails"
