#!/usr/bin/env bash
# smartlife-login.sh — owner-assisted Smart Life re-login for the Tiller home stack.
# Run on the laptop when the owner is ready to scan (root times it):
#   docs/ops/smartlife-login.sh            # login + fetch the new local keys
#   docs/ops/smartlife-login.sh --apply    # ... and roll them out (partsbox key file, LAN check, restarts)
# Each round asks example-vps-secondary (tuya-rekey) for a fresh login QR, renders it to $PNG and
# polls for ROUND_MIN minutes. Smart Life QR tokens "expire in minutes" (undocumented),
# so it re-issues up to ROUNDS times. Earlier tokens stay pending, so a late scan of the
# previous image still completes. The user code goes to the VPS on stdin only, never on
# a command line. Nothing secret is printed.
set -euo pipefail
CODE_FILE=${CODE_FILE:-/home/example/tiller-l1128-shared/secret/smartlife-user-code}
PNG=${PNG:-/home/example/tiller-l1128-shared/smartlife-qr.png}
ROUNDS=${ROUNDS:-6}
ROUND_MIN=${ROUND_MIN:-2.5}
APPLY=""
[ "${1:-}" = "--apply" ] && APPLY="--apply"
VPS=(ssh -o BatchMode=yes -o ConnectTimeout=10 example-vps-secondary)

# One poller at a time: two pollers could both save the session and race its refresh.
"${VPS[@]}" 'systemctl stop tuya-rekey-wait.service 2>/dev/null; true'

for round in $(seq 1 "$ROUNDS"); do
  json=$("${VPS[@]}" /usr/local/bin/tuya-rekey qr < "$CODE_FILE")
  QR_JSON="$json" python3 - "$PNG" <<'PY'
import json, os, sys
import qrcode
d = json.loads(os.environ["QR_JSON"].strip().splitlines()[-1])
if not d.get("ok"):
    sys.exit("QR request failed: %s %s" % (d.get("code"), d.get("msg") or d.get("error")))
img = qrcode.make(d["qr"], error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=12, border=4)
img.save(sys.argv[1])
os.chmod(sys.argv[1], 0o600)
print("fresh QR (issued %s) written to %s" % (d["issued_at"], sys.argv[1]), flush=True)
PY
  echo "round $round/$ROUNDS: show $PNG now (Smart Life: + / Add Device -> Scan, then confirm). Polling ${ROUND_MIN} min..."
  rc=0
  "${VPS[@]}" /usr/local/bin/tuya-rekey wait --minutes "$ROUND_MIN" $APPLY || rc=$?
  if [ "$rc" -ne 10 ]; then      # 10 = nobody scanned yet; anything else = the login happened
    [ "$rc" -eq 0 ] && echo "Smart Life login complete; keys fetched${APPLY:+ and applied}." \
                    || echo "logged in, but a later step exited $rc (see the JSON above)" >&2
    exit "$rc"
  fi
done
echo "no login after $ROUNDS QR codes; run again when the owner is ready" >&2
exit 1
