#!/usr/bin/env bash
# root-escalation-fix.sh: hand code and configuration that root executes back to root.
# Prepared by the 2026-10-06 ops audit (item 7). NOT run automatically; run it
# as root on example-vps:
#
#   root-escalation-fix.sh plan     [PATH...]   report what would change (changes nothing)
#   root-escalation-fix.sh apply    [PATH...]   save a manifest of current owner/group/mode,
#                                               then give every nvx-owned entry to root
#   root-escalation-fix.sh rollback MANIFEST    put back the owner/group/mode the manifest saved
#
# Default PATHs: /usr/local/bin /opt/tiller-releases /usr/local/lib/hermes-agent-2026.9.14
#   /usr/local/lib/python3.12/dist-packages/ai_proxy /opt/tiller /root
#
# Only entries owned by the nvx account change: the uid moves to root if it was
# nvx's, and the group moves to root if it was nvx's group. Entries of other
# accounts are reported and left alone (in /root these are tiller-gf, postgres,
# keyfarm-v2 and farmagent). TILLER_ESCALATION_USER names a different account.
#
# Why: all of these belong to nvx (uid 1000), and root runs or reads them:
#   * /usr/local/bin is the first entry in root's PATH. The directory itself and
#     390 entries belong to nvx. Root cron runs zhipu-coding-retry.py,
#     glm53-watch.py and tripo-*. Root units run gost, qlaude-adapter,
#     geofence-trigger, ai-audit-cron.sh, gh, gpt and
#     proxyjet-http-bridge-from-env. caddy.service runs caddy and the
#     hermes-backup timer runs hermes-backup. activate-shared.py ran
#     apply_patch until 2026-10-06.
#   * /opt/tiller-releases: tiller.service runs the release as root, and the
#     activation runs scripts/activate-shared.py from it.
#   * /usr/local/lib/hermes-agent-2026.9.14: root's hermes-gateway imports nvx-owned
#     gateway/, agent/ and tools/ modules.
#   * /usr/local/lib/python3.12/dist-packages/ai_proxy: root's ai-proxy imports it.
#   * /opt/tiller: tiller.service's own WorkingDirectory/ExecStart if its drop-in goes.
#   * /root: /root/.config (and systemd/user, which holds root's hermes-gateway
#     and hermes-backup user units) belongs to nvx. 19,469 entries in total,
#     13,273 of them under .config.
#
# What this breaks: nothing found. No process running as nvx writes into these
# trees. The only nvx units are captcha-resale and menak (their files are under
# /home/example) and cloudflared (root-owned binary run with --no-autoupdate; config
# in /home/example/.cloudflared). nvx has no crontab, no lingering user manager and
# no ~/.ssh. Nearly every nvx-owned entry last changed on 2026-09-18, the
# migration rsync that kept uid 1000; later changes are root processes writing
# into nvx-owned files. PRESERVE is therefore empty. Name exceptions (a
# colon-separated list of absolute paths; a directory keeps its whole subtree) with
#   TILLER_ESCALATION_PRESERVE=/usr/local/bin/foo:/root/bar
#
# Ownership comes back wherever root copies files from the laptop and keeps
# uid 1000 (rsync -a, scp -p, cp -p, tar). deploy-shared.mjs now syncs with
# --chown=root:root (branch audit-fixes-20261006); Hermes and ai-proxy patching
# must stop preserving the owner too. Rerun `plan` after such a deploy.
#
# Safety: no symlink is followed (lchown) and mount points are not crossed. Apply
# refuses to touch setuid/setgid files or files with capabilities, because chown
# strips both. It holds <PATH>/deploy.lock (taken by deploy-shared.mjs and
# activate-shared.py) when that file exists, so no release is half-synced while
# it runs. The manifest goes to $MANIFEST_DIR (default /root), mode 0600.
set -euo pipefail

usage() { sed -n '6,12p' "$0" >&2; exit 2; }
mode="${1:-}"; [ $# -gt 0 ] && shift
case "$mode" in
  plan|apply) [ $# -gt 0 ] || set -- /usr/local/bin /opt/tiller-releases /usr/local/lib/hermes-agent-2026.9.14 \
      /usr/local/lib/python3.12/dist-packages/ai_proxy /opt/tiller /root ;;
  rollback) [ $# -eq 1 ] || usage ;;
  *) usage ;;
esac
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 2; }

ROOT_ESCALATION_SCRIPT="$(readlink -f "$0")" exec python3 - "$mode" "$@" <<'PY'
import errno, fcntl, json, os, pwd, stat, sys, time

mode, args = sys.argv[1], sys.argv[2:]
account = pwd.getpwnam(os.environ.get('TILLER_ESCALATION_USER', 'nvx'))
UID, GID = account.pw_uid, account.pw_gid
assert UID != 0, 'refusing to treat root as the account to replace'
preserve = [os.path.abspath(p) for p in os.environ.get('TILLER_ESCALATION_PRESERVE', '').split(':') if p]

def preserved(path):
    return any(path == p or path.startswith(p.rstrip('/') + '/') for p in preserve)

def walk(top):
    """Every entry under `top` (itself included) on top's filesystem; symlinks are
    reported, never followed."""
    root = os.lstat(top)
    yield top, root
    for directory, dirs, files in os.walk(top, followlinks=False):
        for name in sorted(dirs) + sorted(files):
            path = os.path.join(directory, name)
            try: info = os.lstat(path)
            except FileNotFoundError: continue
            if stat.S_ISDIR(info.st_mode) and info.st_dev != root.st_dev:
                dirs.remove(name)  # a mount point: leave it and its contents alone
                continue
            yield path, info

def has_caps(path, info):
    if not stat.S_ISREG(info.st_mode): return False
    try:
        os.getxattr(path, 'security.capability', follow_symlinks=False)
        return True
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.ENOTSUP): return False
        raise

def scan(targets):
    changes, dangerous, kept, others = [], [], 0, {}
    for top in targets:
        top = os.path.abspath(top)
        if not os.path.isdir(top) or os.path.islink(top):
            raise SystemExit(top + ': not a directory')
        for path, info in walk(top):
            if info.st_uid != UID and info.st_gid != GID:
                if info.st_uid != 0:
                    owner = (top, info.st_uid)
                    others[owner] = others.get(owner, 0) + 1
                continue
            if preserved(path):
                kept += 1
                continue
            if (info.st_mode & (stat.S_ISUID | stat.S_ISGID) and not stat.S_ISDIR(info.st_mode)) or has_caps(path, info):
                dangerous.append(path)
            changes.append((top, path, info))
    return changes, dangerous, kept, others

def lock(targets):
    handles = []
    for top in targets:
        lockfile = os.path.join(os.path.abspath(top), 'deploy.lock')
        if os.path.isfile(lockfile):
            handle = open(lockfile, 'a')
            try: fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError: raise SystemExit(lockfile + ' is held: a deployment is running; retry when it finishes')
            handles.append(handle)
    return handles

def name(uid):
    try: return pwd.getpwuid(uid).pw_name
    except KeyError: return str(uid)

def report(changes, dangerous, kept, others):
    groups = {}
    for top, path, _ in changes:
        rest = os.path.relpath(path, top)
        key = (top, '.' if rest == '.' else rest.split(os.sep, 1)[0])
        groups[key] = groups.get(key, 0) + 1
    for top in dict.fromkeys(t for t, _ in groups):
        rows = sorted(((count, part) for (t, part), count in groups.items() if t == top), reverse=True)
        print(f'{sum(c for c, _ in rows):>8}  {account.pw_name}-owned under {top}')
        for count, part in rows[:12]: print(f'{count:>16}  {part}')
        if len(rows) > 12: print(f'{sum(c for c, _ in rows[12:]):>16}  ({len(rows) - 12} more top-level entries)')
    for (top, uid), count in sorted(others.items()): print(f'{count:>8}  owned by {name(uid)} under {top} (left alone)')
    if kept: print(f'{kept:>8}  preserved (TILLER_ESCALATION_PRESERVE)')
    for path in dangerous: print(f'REFUSE    setuid/setgid or file capabilities (chown would strip them): {path}')

if mode == 'plan':
    changes, dangerous, kept, others = scan(args)
    report(changes, dangerous, kept, others)
    print(f'{len(changes)} entries would change; plan only, nothing changed')
    sys.exit(3 if dangerous else 0)

if mode == 'apply':
    handles = lock(args)
    changes, dangerous, kept, others = scan(args)
    report(changes, dangerous, kept, others)
    if dangerous: raise SystemExit('refusing: handle the entries above by hand first')
    if not changes:
        print('nothing to change'); sys.exit(0)
    manifest = os.path.join(os.environ.get('MANIFEST_DIR', '/root'), time.strftime('root-escalation-fix-%Y%m%d-%H%M%S.manifest'))
    descriptor = os.open(manifest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as out:
        for _, path, info in changes:
            out.write(json.dumps({'p': path, 'u': info.st_uid, 'g': info.st_gid, 'm': stat.S_IMODE(info.st_mode),
                                  'link': stat.S_ISLNK(info.st_mode)}) + '\n')
        out.flush(); os.fsync(out.fileno())
    print('manifest: ' + manifest)
    failed = 0
    for _, path, info in changes:
        try: os.lchown(path, 0 if info.st_uid == UID else -1, 0 if info.st_gid == GID else -1)
        except FileNotFoundError: pass
        except OSError as error:
            failed += 1; print(f'FAILED {path}: {error}')
    left = scan(args)[0]
    print(f'changed {len(changes) - failed} entries; {len(left)} still {account.pw_name}-owned (excluding preserved)')
    print(f'rollback: {os.environ.get("ROOT_ESCALATION_SCRIPT", "root-escalation-fix.sh")} rollback {manifest}')
    sys.exit(1 if failed or left else 0)

if mode == 'rollback':
    restored = missing = 0
    with open(args[0]) as source:
        for line in source:
            row = json.loads(line)
            if not os.path.lexists(row['p']):
                missing += 1; continue
            os.lchown(row['p'], row['u'], row['g'])
            if not row['link']: os.chmod(row['p'], row['m'])  # chown cleared any setuid bit; put the mode back
            restored += 1
    print(f'restored {restored} entries; {missing} no longer exist')
PY
