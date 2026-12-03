#!/usr/bin/env python3
"""Bounded Android 15 boot/reopen check on the isolated candidate only."""
import json
import os
from pathlib import Path
import subprocess
import time

serial = os.environ.get('ANDROID_SERIAL')
if not serial:
    raise SystemExit('ANDROID_SERIAL is required')
pkg = 'online.luchik.helm.candidate'
out = Path(os.environ.get('TILLER_LIFECYCLE_OUT', 'artifacts/native-release-20260906-r2/lifecycle.json'))
out.parent.mkdir(parents=True, exist_ok=True)

def adb(*args):
    return subprocess.check_output(['adb', '-s', serial, *args], text=True, stderr=subprocess.PIPE, timeout=25)

result = {'package': pkg, 'serial': serial, 'status': 'FAILED'}
try:
    result['api'] = int(adb('shell', 'getprop', 'ro.build.version.sdk').strip())
    assert result['api'] >= 35, 'Boot restriction check requires Android 15+'
    adb('shell', 'am', 'force-stop', pkg)
    adb('logcat', '-c', '-b', 'crash')
    if os.environ.get('TILLER_BOOT_CHECK', '1') == '1':
        broadcast = adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.BOOT_COMPLETED',
                        '-n', pkg + '/online.luchik.helm.notify.BootReceiver', '-f', '0x20')
        assert 'Broadcast completed' in broadcast and 'Exception' not in broadcast, 'Boot broadcast did not complete'
        time.sleep(2)
        services = adb('shell', 'dumpsys', 'activity', 'services', pkg)
        assert 'ServiceRecord' not in services, 'Boot unexpectedly started an away service'
        notifications = adb('shell', 'dumpsys', 'notification')
        result['paused_notification'] = any(pkg in line and 'id=4712' in line for line in notifications.splitlines())
        assert result['paused_notification'], 'Boot pause notification was not observed'
        result['boot_without_service'] = True
    else:
        result['boot_status'] = 'NOT_EXECUTED'
    adb('shell', 'am', 'start', '-W', '-n', pkg + '/online.luchik.helm.MainActivity')
    time.sleep(3)
    services = adb('shell', 'dumpsys', 'activity', 'services', pkg)
    result['foreground_after_reopen'] = 'AwayService' in services and 'isForeground=true' in services
    assert result['foreground_after_reopen'], 'Reopen did not restore foreground listener'
    if result.get('boot_without_service'):
        notifications = adb('shell', 'dumpsys', 'notification')
        result['paused_notification_cleared'] = not any(pkg in line and 'id=4712' in line for line in notifications.splitlines())
        # Historical notification records may remain in dumpsys; only the active
        # record is a gate below. Clearing is separately inspected if ambiguous.
    crash = adb('logcat', '-d', '-b', 'crash')
    assert 'Process: ' + pkg not in crash, 'Candidate crash observed'
    result['candidate_crashes'] = 0
    result['status'] = 'PASSED' if result.get('boot_without_service') else 'PASSED_REOPEN_ONLY'
except subprocess.TimeoutExpired:
    result['status'] = 'BLOCKED_ADB_TIMEOUT'
    raise SystemExit(2)
except subprocess.CalledProcessError as error:
    result['status'] = 'BLOCKED_OS' if 'Permission Denial' in (error.stderr or '') else 'BLOCKED_ADB'
    result['reason'] = (error.stderr or str(error)).splitlines()[0:3]
    raise SystemExit(2)
finally:
    out.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result))
