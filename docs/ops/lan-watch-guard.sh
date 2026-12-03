#!/bin/sh
# self-heal home-lan-watch (cron, every 5 min).
# Since 2026-11-28 the watcher writes a status file every 15 s and logs only on
# change, so freshness is judged by that file (the log may rightly be quiet for
# hours). A hung interpreter stops refreshing it; systemd restarts a crash.
STATUS="$HOME/.local/state/tiller/home-lan-watch.status.json"
LOG="$HOME/.home-lan-watch.log"
FILE="$STATUS"; [ -f "$FILE" ] || FILE="$LOG"
[ -f "$FILE" ] || exit 0
find "$FILE" -mmin +10 | grep -q . || exit 0
if systemctl --user is-enabled --quiet home-lan-watch.service 2>/dev/null; then
  systemctl --user restart home-lan-watch.service
  echo "$(date) guard: restarted stale home-lan-watch (systemd)" >> "$LOG"
else
  pkill -f "^/home/example/.venvs/tuya/bin/python /home/example/.local/bin/home-lan-watch.py"
  sleep 2
  nohup /home/example/.venvs/tuya/bin/python "$HOME/.local/bin/home-lan-watch.py" >> "$LOG" 2>&1 &
  echo "$(date) guard: restarted stale home-lan-watch" >> "$LOG"
fi
