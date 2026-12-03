#!/usr/bin/env bash
# Tiller UI test matrix — Maestro flows + adb crash detection.
#
#   mobile/ui-tests/run.sh [flow-substring]
#
# Drives the selected app package through deterministic, named flows.
# Screenshots land in ui-tests/out/<ts>/. Every flow runs with a cleared crash
# buffer; any FATAL EXCEPTION in the selected package fails it.
#
# Deliberately NO monkey/fuzz: random taps on this app flip real house
# switches and message a live home agent. Deterministic flows only.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MAESTRO="${MAESTRO_BIN:-$HOME/.maestro/bin/maestro}"
export JAVA_HOME="${JAVA_HOME:-$HOME/.local/jdks/jdk-21}"
# First run blocks on an analytics consent prompt — never let it.
export MAESTRO_CLI_NO_ANALYTICS=1
SERIAL="${ANDROID_SERIAL:-}"
[ -n "$SERIAL" ] || { echo "Set ANDROID_SERIAL to the intended device from adb devices -l"; exit 2; }
export ANDROID_SERIAL="$SERIAL"
PKG="${TILLER_PACKAGE:-online.luchik.helm}"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$HERE/out/$STAMP"
mkdir -p "$OUT"

# Samsung drops the wireless link under sustained automation — reconnect
# via mdns before every flow rather than dying mid-suite.
reconnect() {
  adb -s "$SERIAL" get-state >/dev/null 2>&1 && return 0
  # Never switch targets or disconnect unrelated devices during a matrix.
  [[ "$SERIAL" == *:* ]] && adb connect "$SERIAL" >/dev/null 2>&1
  adb -s "$SERIAL" get-state >/dev/null 2>&1
}

pass=0; fail=0; failed=()
selected=0
for flow in "$HERE"/flows/*.yaml; do
  name="$(basename "$flow" .yaml)"
  # Helper/onboarding flows are opt-in and the home-toggle flow controls a real
  # lamp. Neither belongs in a generic matrix, even if no filter was supplied.
  [[ "$name" == _* ]] && continue
  if [[ -n "${TILLER_SKIP_FLOWS:-}" && ",$TILLER_SKIP_FLOWS," == *",$name,"* ]]; then
    echo "SKIP  $name (explicit test scope)"
    continue
  fi
  if [ "$name" = "03-home-toggle" ]; then
    echo "SKIP  $name (physical home action disabled)"
    continue
  fi
  [ -n "${1:-}" ] && [[ "$name" != *"$1"* ]] && continue
  selected=$((selected+1))
  reconnect || { echo "SKIP  $name (no device)"; fail=$((fail+1)); failed+=("$name:no-device"); continue; }
  adb -s "$SERIAL" logcat -c -b crash 2>/dev/null
  echo "── $name"
  # Maestro's top-level appId is static YAML. Render only the first line into
  # a disposable file so the same bounded flow can target a side-by-side
  # candidate without duplicating every flow in source.
  rendered_flow="$(mktemp --suffix=-"$name".yaml)"
  sed "1s|^appId:.*$|appId: $PKG|" "$flow" > "$rendered_flow"
  # Maestro does not honor ANDROID_SERIAL for device selection. Pin the same
  # transport used by every surrounding adb assertion so duplicate mDNS rows
  # for one physical phone cannot split the flow and its crash checks.
  if (cd "$HERE" && timeout 300 "$MAESTRO" test --platform android --udid "$SERIAL" "$rendered_flow" < /dev/null --debug-output "$OUT/$name" > "$OUT/$name.log" 2>&1); then
    status=ok
  else
    status=flow-failed
  fi
  rm -f -- "$rendered_flow"
  crash="$(adb -s "$SERIAL" logcat -d -b crash 2>/dev/null | rg -F -c "Process: $PKG" || true)"
  if [ "${crash:-0}" -gt 0 ] 2>/dev/null; then
    adb -s "$SERIAL" logcat -d -b crash > "$OUT/$name.crash.log" 2>/dev/null
    status=CRASHED
  fi
  if [ "$status" = ok ]; then
    echo "PASS  $name"; pass=$((pass+1))
  else
    echo "FAIL  $name ($status) — see $OUT/$name.log"; fail=$((fail+1)); failed+=("$name:$status")
  fi
done
if [ "$selected" -eq 0 ]; then
  echo "No runnable flow matched the filter; no tests executed"
  exit 2
fi
# flows write screenshots relative to ui-tests/ — gather them (newer
# maestro buries takeScreenshot output inside the debug tree instead)
mv "$HERE"/out/*.png "$OUT"/ 2>/dev/null
find "$OUT" -path '*takeScreenshot*' -name '*.png' -exec cp {} "$OUT"/ \; 2>/dev/null
# a flow can pass on cached semantics while the surface renders nothing —
# flag any near-uniform (blank/black) screenshot
if ! python3 "$HERE/shot-sanity.py" "$OUT"; then
  fail=$((fail+1)); failed+=("shot-sanity")
fi
echo "── ui matrix: $pass pass, $fail fail → $OUT"
[ "$fail" -eq 0 ]
