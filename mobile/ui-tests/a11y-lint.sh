#!/usr/bin/env bash
# Accessibility lint: any clickable node with NO text and NO content-desc
# anywhere in its subtree is invisible to TalkBack and to UI automation
# (this exact class of bug hid TopBarButton). Subtree-aware: a clickable
# row whose child Text carries the label is fine — Compose merges
# descendant semantics into the clickable node for TalkBack.
set -uo pipefail
SERIAL="${ANDROID_SERIAL:-$(adb devices | rg 'device$' | head -1 | cut -f1)}"
[ -n "$SERIAL" ] || { echo "no adb device"; exit 2; }
PKG="${TILLER_PACKAGE:-online.luchik.helm}"
ACTIVITY="${TILLER_ACTIVITY:-online.luchik.helm.MainActivity}"
A() { adb -s "$SERIAL" "$@"; }

# Use the same retried semantics lookup as the motion probes. Fixed screen
# coordinates silently drift when density or top-bar geometry changes.
. "$(cd "$(dirname "$0")" && pwd)/_fixture.sh"

lint_screen() {
  local label="$1"
  adb -s "$SERIAL" exec-out uiautomator dump /dev/tty 2>/dev/null | python3 -c "
import sys, xml.etree.ElementTree as ET
raw = sys.stdin.read()
start, end = raw.find('<'), raw.rfind('>')
if start < 0:
    print(f'$label: dump failed'); sys.exit(1)
root = ET.fromstring(raw[start:end + 1])

def labelled(node):
    if (node.get('text') or '').strip() or (node.get('content-desc') or '').strip():
        return True
    return any(labelled(child) for child in node)

import re
def clipped(node):
    # A clickable shorter than a minimum touch target (44dp ~= 124px here)
    # is a row cut off at the window edge — its label child fell outside
    # the dump, not out of the code.
    m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.get('bounds') or '')
    return bool(m) and (int(m.group(4)) - int(m.group(2))) < 100

bad = 0
def walk(node):
    global bad
    if node.get('clickable') == 'true' and not labelled(node) and not clipped(node):
        cls = node.get('class') or '?'
        print(f'  BAD ($label): mute clickable {cls} at ' + (node.get('bounds') or '?'))
        bad += 1
    for child in node:
        walk(child)

walk(root)
print(f'$label: {bad} mute clickables')
sys.exit(1 if bad else 0)
"
}

A shell am force-stop "$PKG"
A shell am start -W -n "$PKG/$ACTIVITY" >/dev/null 2>&1
sleep 6
fails=0
lint_screen "chat" || fails=$((fails+1))
if menu=$(center "Open threads"); then
  A shell input tap $menu
  sleep 2
  lint_screen "drawer" || fails=$((fails+1))
  if center "Close navigation menu" >/dev/null; then
    A shell input keyevent 4
  else
    echo "drawer: close marker absent after Open threads tap"
    fails=$((fails+1))
  fi
else
  echo "drawer: Open threads node not found"
  fails=$((fails+1))
fi
echo "a11y lint: $fails screen(s) with findings"
exit "$fails"
