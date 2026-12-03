#!/usr/bin/env bash
# Shared device-fixture helpers for the gfxinfo harness (motion.sh, jank.sh).
# Sourced, never executed. The caller sets SERIAL and PKG first and defines
# A() as its adb wrapper.
#
# These live here because both harnesses need the same thing and got it wrong
# in the same way: a fresh launch has an EMPTY transcript and no scrollable
# node, so a fling renders nothing and the probe reports zero frames. That is a
# fixture gap, not a motion defect, and both scripts used to report it as one.

# Raw uiautomator XML for the current screen. Retried: a dump taken while the
# window is still animating can come back empty or truncated.
dump() {
  local xml="" try
  for try in 1 2 3; do
    xml=$(A exec-out uiautomator dump /dev/tty 2>/dev/null)
    if [ ${#xml} -gt 200 ] && [[ $xml == *"<node"* ]]; then
      printf '%s' "$xml"
      return 0
    fi
    sleep 0.6
  done
  printf '%s' "$xml"
  return 1
}

# center of the node carrying a content-desc, from a live ui dump.
# The label travels in the environment, not spliced into the python source,
# so a label containing a quote can't corrupt the matcher.
center() {
  local xml
  xml=$(dump) || true
  printf '%s' "$xml" | CD="$1" python3 -c "
import os, re, sys
want = 'content-desc=\"%s\"' % os.environ['CD']
xml = sys.stdin.read()
for node in re.finditer(r'<node[^>]*/?>', xml):
    n = node.group(0)
    if want in n:
        m = re.search(r'bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"', n)
        if m:
            l, t, r, b = map(int, m.groups())
            print((l + r) // 2, (t + b) // 2)
            sys.exit(0)
sys.exit(1)
"
}

# Open the newest history thread so the transcript has something to scroll.
# Returns non-zero (and backs out of the drawer) if no row can be found.
open_thread() {
  local menu row
  menu=$(center "Open threads") || return 1
  A shell input tap $menu
  sleep 2.5
  # first history row sits below the search field and any running-agents card
  row=$(dump | python3 -c "
import re, sys
x = sys.stdin.read()
best = None
for n in re.finditer(r'<node[^>]*/?>', x):
    s = n.group(0)
    if 'clickable=\"true\"' not in s:
        continue
    m = re.search(r'bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"', s)
    if not m:
        continue
    l, t, r, b = map(int, m.groups())
    if b - t < 90 or r - l < 500 or t < 1000:
        continue
    if best is None or t < best[1]:
        best = (l, t, r, b)
if best:
    print((best[0] + best[2]) // 2, (best[1] + best[3]) // 2)
else:
    sys.exit(1)
") || { A shell input keyevent 4; return 1; }
  A shell input tap $row
  sleep 3.5
}

# How many scrollable nodes are on screen right now. A fling can only render
# frames if this is > 0; callers assert it instead of measuring nothing.
scrollable_count() {
  dump | rg -c 'scrollable="true"' || echo 0
}
