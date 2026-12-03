#!/usr/bin/env bash
# Codex app-server protocol drift check.
#
# The app-server JSON-RPC protocol is version-pinned by design: OpenAI's own
# compatibility mechanism is "regenerate the schema from the installed binary"
# (codex app-server generate-json-schema). We vendor the schema for the version
# we develop against under server/codex-schema/<version>/ and diff on demand.
#
# Usage:
#   tools/codex-schema-check.sh          # diff installed codex vs newest vendored
#   tools/codex-schema-check.sh --adopt  # vendor the installed version's schema
#
# Exit codes: 0 = no drift, 1 = drift or version unvendored, 2 = tooling error.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STORE="$ROOT/server/codex-schema"

command -v codex >/dev/null || { echo "codex not on PATH" >&2; exit 2; }
ver="$(codex --version 2>/dev/null | awk '{print $2}')"
[ -n "$ver" ] || { echo "could not read codex version" >&2; exit 2; }

if [ "${1:-}" = "--adopt" ]; then
  mkdir -p "$STORE/$ver"
  codex app-server generate-json-schema --out "$STORE/$ver"
  echo "vendored schema for codex $ver → server/codex-schema/$ver ($(ls "$STORE/$ver" | wc -l) files)"
  exit 0
fi

pinned="$(ls -1 "$STORE" 2>/dev/null | sort -V | tail -1)"
[ -n "$pinned" ] || { echo "no vendored schema; run with --adopt first" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
codex app-server generate-json-schema --out "$tmp" >/dev/null

if diff -rq "$STORE/$pinned" "$tmp" >/dev/null 2>&1; then
  echo "OK: codex $ver protocol matches vendored $pinned"
  exit 0
fi

echo "DRIFT: installed codex $ver differs from vendored $pinned" >&2
echo "--- changed files ---" >&2
diff -rq "$STORE/$pinned" "$tmp" | sed 's/^/  /' >&2 || true
python3 - "$STORE/$pinned" "$tmp" <<'PY' >&2 || true
import json, os, sys
def methods(root, name):
    path = os.path.join(root, name + '.json')
    if not os.path.exists(path): return set()
    d = json.load(open(path))
    out = set()
    for v in d.get('oneOf') or d.get('anyOf') or []:
        m = (v.get('properties') or {}).get('method') or {}
        name = m.get('const') or (m.get('enum') or [None])[0]
        if name: out.add(name)
    return out
for family in ('ClientRequest', 'ServerRequest', 'ServerNotification'):
    old, new = methods(sys.argv[1], family), methods(sys.argv[2], family)
    print(f'--- method-level diff ({family}) ---')
    for m in sorted(old - new): print(f'  REMOVED: {m}')
    for m in sorted(new - old): print(f'  ADDED:   {m}')
    if old == new: print('  (method set unchanged — shapes may have changed; inspect file diff)')
    # A server request nobody answers parks a codex turn forever: name it loudly.
    if family == 'ServerRequest' and new - old:
        print('  !! new server requests: route each in server/src/appserver.ts onServerRequest'
              ' (dock, clarify, or immediate answer) before adopting')
PY
echo "Review the diff, fix server/src/appserver.ts callers if needed, then re-vendor: tools/codex-schema-check.sh --adopt" >&2
exit 1
