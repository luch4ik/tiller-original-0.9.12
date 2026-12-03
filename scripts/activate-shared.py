"""VPS activation: shared application code, unchanged private runtime data.

    activate-shared.py <release-dir>             activate a staged release
    activate-shared.py <release-dir> --check     health checks only
    activate-shared.py --rollback [release-id]   re-activate the release that was live
                                                 before the current one (or the named one)
    activate-shared.py --prune [--dry-run]       delete releases nobody can need

A rollback is an ordinary activation of an older release directory: the same idle
checks, leases, drop-ins, single restart transaction, health checks and automatic
revert. `--force` turns the idle checks and leases into warnings, for a release so
broken it cannot report its own status (in-flight turns may be cut off).

Pruning keeps the live release, the one before it, the three newest and the one
being activated; it runs after a successful activation or rollback only when
TILLER_PRUNE_RELEASES=1 (or --prune) is given. The default keeps every release.
--rollback and --prune take /opt/tiller-releases/deploy.lock themselves.
"""
import base64
import fcntl
import hashlib
import hmac
import importlib.util
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import urlsplit

# Releases are immutable: never drop __pycache__ into one (root runs this script,
# and the provisioner it imports, from inside the release directory).
sys.dont_write_bytecode = True

BASE = Path('/opt/tiller-releases')
CURRENT = BASE / 'current'
# <unix-ms>-<label>-<8 hex>: deploy-shared.mjs mints "-shared-"; one-off publishes
# have used other labels ("-attachments-").
RELEASE_NAME = re.compile(r'^\d{13}-[a-z][a-z0-9-]*-[a-f0-9]{8}$')
KEEP_NEWEST = 3
USAGE = 'usage: activate-shared.py <release-dir> [--check|--prune] | --rollback [release-id] [--force] | --prune [--dry-run]'

def run(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=120).strip()

def environment(file):
    result = {}
    for line in Path(file).read_text().splitlines():
        if '=' in line and not line.startswith('#'):
            key, value = line.split('=', 1)
            result[key] = shlex.split(value)[0] if value else ''
    return result

def base36(number):
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    out = ''
    while True:
        number, rest = divmod(number, 36)
        out = digits[rest] + out
        if not number: return out

def credential(workspace, deploy=False):
    secret = environment(workspace['env'])['TILLER_TOKEN']
    now = int(time.time()*1000)
    # ts1 carries its issue time ahead of a `~` (server/src/auth.ts): a helm with a
    # session revocation epoch dates a token without it to expiry minus 30 days.
    payload = (f'ts2.{now+600000}.deploy.' if deploy else f'ts1.{now+600000}.{base36(now)}~') + secrets.token_urlsafe(18)
    signature = base64.urlsafe_b64encode(hmac.new(secret.encode(), payload.encode(), hashlib.sha256).digest()).decode().rstrip('=')
    return payload + '.' + signature

def request(workspace, path, body=None, token=None, deploy=False):
    if workspace.get('socket'):
        connection = http.client.HTTPConnection('localhost', timeout=20)
        connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.sock.settimeout(20)
        connection.sock.connect(workspace['socket'])
    else:
        url = urlsplit(workspace['url'])
        connection = http.client.HTTPConnection(url.hostname, url.port, timeout=20)
    try:
        connection.request('POST' if body is not None else 'GET', path,
            json.dumps(body) if body is not None else None,
            {'Authorization':'Bearer '+(token or credential(workspace, deploy)), 'Content-Type':'application/json'})
        response = connection.getresponse()
        data = response.read()
        try: data = json.loads(data)
        except ValueError: data = None
        return response.status, data
    finally:
        connection.close()

def health(workspaces, release=None):
    for workspace in workspaces:
        code, body = request(workspace, '/api/session')
        assert code == 200 and body.get('authenticated'), workspace['id'] + ': authentication failed'
        if release:
            expected = json.loads((release / 'dist/version.json').read_text())
            assert request(workspace, '/version.json')[1] == expected, workspace['id'] + ': wrong web release'
        if release and (release / 'server/src/capabilities.ts').exists():
            code, capabilities = request(workspace, '/api/capabilities')
            assert code == 200 and isinstance(capabilities, dict), 'Capabilities unavailable'
            private = bool(workspace.get('socket'))
            assert capabilities.get('owner') is (not private), 'Wrong workspace permissions'
            assert capabilities.get('coding') is (not private), 'Wrong coding permissions'
            code, models = request(workspace, '/api/models')
            assert code == 200 and isinstance(models, dict), 'Model catalogue unavailable'
            code, voice = request(workspace, '/api/realtime/models')
            assert code == 200 and isinstance(voice.get('models'), list), 'Voice status unavailable'
        if workspace.get('socket'):
            assert request(workspace, '/api/models', token='invalid')[0] == 401
            for route in ['/api/fs/list', '/api/studio/state']:
                assert request(workspace, route)[0] == 403, 'Owner endpoint exposed'
            owner = next((w for w in workspaces if not w.get('socket')), None)
            if owner:
                assert request(workspace, '/api/models', token=credential(owner))[0] == 401, 'Cross-workspace credential accepted'
                assert request(owner, '/api/models', token=credential(workspace))[0] == 401, 'Cross-workspace credential accepted'
            for other in workspaces:
                if other['id'] != workspace['id']:
                    assert request(workspace, '/api/models', token=credential(other))[0] == 401, 'Cross-workspace credential accepted'
        print(workspace['id'] + ': authenticated, release and isolation checks passed', flush=True)

def idle(workspace):
    code, status = request(workspace, '/api/deploy/status', deploy=True)
    assert code == 200, workspace['id'] + ': deploy status unavailable'
    assert not any(status.get(k) for k in ['activeTurns','staleTurns','approvals','clarifies','pending','draining']), workspace['id'] + ': active work; deployment deferred'
    if workspace.get('socket'):
        jobs = Path('/var/lib') / ('tiller-'+workspace['id']+'-code-state') / 'jobs'
        for file in jobs.glob('proc_*.json'):
            assert json.loads(file.read_text()).get('status') != 'running', 'Private code job active; deployment deferred'
        env = environment(workspace['env'])
        pid = run('systemctl','show','-p','MainPID','--value',workspace['service'])
        worker = "import json,sys,urllib.request;p=json.load(sys.stdin);r=urllib.request.Request(p['url']+'/health/detailed',headers={'Authorization':'Bearer '+p['key']});b=json.load(urllib.request.urlopen(r,timeout=10));print(json.dumps({'busy':b['gateway_busy'],'runs':b['readiness']['checks']['background_queues']['active_api_runs']}))"
        result = subprocess.run(['nsenter','-t',pid,'-n','python3','-c',worker],
            input=json.dumps({'url':env['TILLER_HERMES_URL'],'key':env['TILLER_HERMES_KEY']}), text=True, capture_output=True, timeout=20)
        assert result.returncode == 0, 'Private Hermes health unavailable'
        state = json.loads(result.stdout)
        assert not state['busy'] and state['runs'] == 0, 'Private Hermes has active runs'

def write_atomic(file, content, mode=0o644):
    """Replace `file` in one rename: a crash leaves the old or the new bytes, never half."""
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=file.parent, prefix='.'+file.name+'.', suffix='.next')
    try:
        with os.fdopen(descriptor, 'w') as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, file)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    directory = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(directory)
    finally: os.close(directory)

def patch(file, content):
    """Install a unit file or drop-in. Written directly by this (root) process: it
    used to pipe a diff into /usr/local/bin/apply_patch, a helper root executed
    from a directory a non-root account could write."""
    file = Path(file)
    old = file.read_text() if file.exists() else None
    if old == content: return
    write_atomic(file, content, (file.stat().st_mode & 0o7777) if old is not None else 0o644)

def dropins(workspaces):
    result = {}
    for w in workspaces:
        file = Path('/etc/systemd/system') / (w['service']+'.d') / '90-shared-release.conf'
        if w.get('socket'):
            content = '[Service]\nExecStart=\nExecStart=/usr/bin/node /app/docs/ops/private-launch.mjs\nBindReadOnlyPaths=\nBindReadOnlyPaths=/usr /etc/ssl /etc/ld.so.cache\nBindReadOnlyPaths=/opt/tiller-releases/current:/app\nBindReadOnlyPaths='+w['brokerRuntime']+':/run/model\n'
            broker = Path('/etc/systemd/system') / (w['brokerService']+'.d') / '90-shared-release.conf'
            result[broker] = '[Service]\nEnvironment=TILLER_BROKER_CONFIG='+w['brokerConfig']+'\nEnvironment=TILLER_BROKER_SOCKET='+w['brokerRuntime']+'/model.sock\nExecStart=\nExecStart=/usr/bin/node /opt/tiller-releases/current/docs/ops/model-broker.mjs\n'
        else:
            content = '[Service]\nWorkingDirectory=/opt/tiller-releases/current\nExecStart=\nExecStart=/usr/bin/node /opt/tiller-releases/current/node_modules/.bin/tsx server/src/index.ts\n'
        if w.get('socket'):
            # systemd resets BOTH bind lists when either list is cleared.
            content += 'BindPaths='+w['home']+' '+str(Path(w['socket']).parent)+':/run/private\n'
        if w.get('socket'):
            result[broker] += 'StateDirectory=tiller-'+w['id']+'-model\nEnvironment=TILLER_BROKER_STATE=tiller-'+w['id']+'-model\n'
            # Simple units count as started at fork, before RuntimeDirectory exists; the chat
            # unit's bind of brokerRuntime then races it (226/NAMESPACE). exec waits for execve.
            result[broker] += 'Type=exec\nRuntimeDirectoryPreserve=restart\n'
        result[file] = content.replace('\\n', '\n')
    return {p:content.replace('\\n','\n') for p,content in result.items()}

def point(target):
    temporary = BASE / ('next-'+str(os.getpid()))
    temporary.symlink_to(target)
    temporary.replace(CURRENT)

def restart(workspaces):
    services = [w['service'] for w in workspaces]
    brokers = [w['brokerService'] for w in workspaces if w.get('brokerService')]
    code = ['tiller-'+w['id']+'-code.service' for w in workspaces if w.get('socket') and (CURRENT/'docs/ops/workspace-code.py').exists()]
    run('systemctl','reset-failed',*services,*brokers)
    # ONE transaction. Restarting a broker on its own made systemd start its
    # Requires= dependent (tiller-gf) too; the separate restart that followed
    # replaced that job and SIGTERMed the dependent's ExecStartPre at every
    # activation (AUDIT-2026-09-20 §15). In a single job set systemd orders the
    # broker before its dependents and each service starts exactly once.
    run('systemctl','restart',*code,*brokers,*services)

def wait_healthy(workspaces, release=None):
    for attempt in range(40):
        try:
            health(workspaces, release)
            return
        except (AssertionError, OSError, http.client.HTTPException):
            if attempt == 39: raise
            time.sleep(1)

def activate_transaction(workspaces, release, changes, previous, saved):
    try:
        point(release)
        for file, content in changes.items(): patch(file, content)
        run('systemctl','daemon-reload')
        restart(workspaces)
        wait_healthy(workspaces, release)
    except Exception as error:
        # Report the cause BEFORE restoring: if the restore's own health wait
        # fails too, its exception would otherwise be the only one anyone sees.
        print(f'Activation failed: {type(error).__name__}: {error}', flush=True)
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.strip(), flush=True)
        traceback.print_exc()
        if previous: point(previous)
        elif CURRENT.is_symlink(): CURRENT.unlink()
        for file, content in saved.items():
            if content is None:
                Path(file).unlink(missing_ok=True)
            else: patch(file, content)
        run('systemctl','daemon-reload')
        restart(workspaces)
        wait_healthy(workspaces, previous)
        print('Activation failed; previous services restored.', flush=True)
        raise

def workspaces_for(release):
    registry = Path('/etc/tiller/workspaces.json')
    return json.loads((registry if registry.exists() else release/'docs/ops/workspaces.json').read_text())['workspaces']

def is_release(path):
    path = Path(path)
    return (path.parent == BASE and bool(RELEASE_NAME.match(path.name)) and not path.is_symlink()
            and (path/'dist/version.json').is_file() and (path/'server').is_dir())

def releases():
    """Release directories, oldest first (names start with their creation time in ms)."""
    if not BASE.is_dir(): return []
    return sorted((p for p in BASE.iterdir() if p.is_dir() and not p.is_symlink() and RELEASE_NAME.match(p.name)), key=lambda p: p.name)

def live():
    return CURRENT.resolve() if CURRENT.exists() else None

def history():
    """Activation records (activation-<unix>.json), newest first."""
    rows = []
    for file in BASE.glob('activation-*.json'):
        stamp = file.stem.split('-', 1)[1]
        if not stamp.isdigit(): continue
        try: record = json.loads(file.read_text())
        except (OSError, ValueError): continue
        if isinstance(record, dict): rows.append((int(stamp), file.name, record))
    return [record for _, _, record in sorted(rows, key=lambda row: row[:2], reverse=True)]

def rollback_target(current):
    """The release that was live before `current`: the newest activation record
    that did not fail, belongs to `current` (records before 2026-10-06 do not name
    their release), and whose `previous` is a different release still on disk.
    After a rollback this is the release rolled back from, so a second --rollback
    undoes the first; name a release to go further back."""
    for record in history():
        if record.get('result') == 'failed': continue
        if record.get('release') and Path(record['release']) != current: continue
        previous = record.get('previous')
        if previous and Path(previous) != current and is_release(previous):
            return Path(previous)
    return None

def named_release(name):
    path = Path(name)
    path = (path if path.is_absolute() else BASE / path).resolve()
    assert is_release(path), name + ' is not a release in ' + str(BASE)
    return path

def releases_in_use(candidates):
    """Releases a running process still uses: its cwd, root or executable, a mapped
    file, or a mount. Sandboxed services see their release through a bind mount in
    their own mount namespace, so each namespace's mountinfo is read once."""
    names = {p.name: p for p in candidates}
    pattern = re.compile(re.escape(str(BASE)) + r'/([^/\s]+)')
    used, namespaces = set(), set()
    for process in Path('/proc').iterdir():
        if not process.name.isdigit(): continue
        texts = []
        for link in ('cwd', 'root', 'exe'):
            try: texts.append(os.readlink(process / link))
            except OSError: pass
        tables = ['maps']
        try:
            namespace = os.readlink(process / 'ns/mnt')
            if namespace not in namespaces:
                namespaces.add(namespace)
                tables.append('mountinfo')
        except OSError: pass
        for table in tables:
            try: texts.append((process / table).read_text(errors='replace'))
            except OSError: pass
        for text in texts:
            for match in pattern.finditer(text):
                if match.group(1) in names: used.add(names[match.group(1)])
    return used

def prune(keep=(), dry_run=False, newest=KEEP_NEWEST):
    """Delete every release except the live one, the rollback target, `keep`
    (the release being activated and the one it replaced), the `newest` most
    recent, and any a running process still uses. Releases hard-link unchanged
    files (deploy-shared.mjs --link-dest), so this frees only what was unique."""
    found = releases()
    current = live()
    keep = {Path(p) for p in keep if p}
    if current:
        keep.add(current)
        target = rollback_target(current)
        if target: keep.add(target)
    keep.update(found[-newest:] if newest > 0 else [])
    candidates = [p for p in found if p not in keep]
    busy = releases_in_use(candidates) if candidates else set()
    removed = []
    for path in candidates:
        if path in busy:
            print('keeping '+path.name+': still in use by a running process', flush=True)
            continue
        print(('would prune ' if dry_run else 'pruning ')+path.name, flush=True)
        if not dry_run: shutil.rmtree(path)
        removed.append(path)
    print(f'{len(found)-len(removed)} of {len(found)} releases kept', flush=True)
    return removed

def deploy_lock():
    """The lock deploy-shared.mjs takes with flock(1) around activation, held
    while the returned file stays open."""
    handle = open(BASE / 'deploy.lock', 'a')
    try: fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise SystemExit(str(BASE/'deploy.lock')+' is held by another deployment; retry when it finishes (do not wrap --rollback or --prune in flock).')
    return handle

def release_dropins(release, workspaces):
    """The unit drop-ins `release` was built to run under: its own dropins(), so a
    rollback restores what that release expects, not what a newer one does."""
    script = release / 'scripts/activate-shared.py'
    if script.exists() and script.resolve() != Path(__file__).resolve():
        spec = importlib.util.spec_from_file_location('activation_'+release.name.replace('-', '_'), script)
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        if hasattr(module, 'dropins'): return module.dropins(workspaces)
    return dropins(workspaces)

def finish(record, body, result):
    body['result'] = result
    write_atomic(record, json.dumps(body))

def activate(release, kind='activation', force=False, prune_after=False):
    workspaces = workspaces_for(release)
    for w in workspaces:
        try: idle(w)
        except Exception as error:
            if not force: raise
            print(f'WARNING (--force): {w["id"]}: idle check failed: {type(error).__name__}: {error}', flush=True)
    changes = release_dropins(release, workspaces)
    # A failed first migration can leave an unused pointer. Only call it a
    # rollback release if the shared-service configuration was active.
    previous = CURRENT.resolve() if CURRENT.exists() and all(p.exists() for p in changes) else None
    if (release/'scripts/provision-workspace-code.py').exists():
        spec = importlib.util.spec_from_file_location('provision',release/'scripts/provision-workspace-code.py')
        provision = importlib.util.module_from_spec(spec); spec.loader.exec_module(provision)
        for w in workspaces:
            if w.get('socket'):
                changes[Path('/etc/systemd/system')/('tiller-'+w['id']+'-code.service')] = provision.unit(w)
        # Prepare directories/identities only; units are switched and rolled back
        # transactionally with the matching release files below.
        provision.provision(release, configure_units=False)
    saved = {str(p):p.read_text() if p.exists() else None for p in changes}
    record = BASE / ('activation-'+str(int(time.time()))+'.json')
    body = {'previous':str(previous) if previous else None,'release':str(release),'kind':kind,'dropins':saved}
    write_atomic(record, json.dumps(body))
    for w in workspaces:
        try:
            code, lease = request(w, '/api/deploy/prepare', {}, deploy=True)
            assert code == 200 and lease.get('ready'), w['id']+': could not acquire idle lease'
        except Exception as error:
            if not force: raise
            print(f'WARNING (--force): {w["id"]}: no idle lease: {type(error).__name__}: {error}', flush=True)
    try:
        activate_transaction(workspaces, release, changes, previous, saved)
    except BaseException:
        finish(record, body, 'failed')
        raise
    finish(record, body, 'activated')
    print(('Shared VPS release rolled back to: ' if kind == 'rollback' else 'Shared VPS release activated: ')+release.name, flush=True)
    if prune_after:
        # Never fail a deployment over housekeeping.
        try: prune(keep={release, previous})
        except Exception as error: print(f'release pruning skipped: {type(error).__name__}: {error}', flush=True)

def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    options = {a for a in argv if a.startswith('--')}
    arguments = [a for a in argv if not a.startswith('--')]
    if '--rollback' in options: allowed = {'--rollback', '--force', '--prune'}
    elif arguments: allowed = {'--check', '--force', '--prune'}
    else: allowed = {'--prune', '--dry-run'}
    if len(arguments) > 1 or not options <= allowed or (not arguments and '--rollback' not in options and '--prune' not in options):
        raise SystemExit(USAGE)
    prune_after = '--prune' in options or os.environ.get('TILLER_PRUNE_RELEASES') == '1'
    if '--rollback' in options:
        with deploy_lock():
            current = live()
            assert current, 'No release is live; nothing to roll back'
            target = named_release(arguments[0]) if arguments else rollback_target(current)
            assert target, 'No earlier release is recorded; name one: '+' '.join(p.name for p in releases())
            assert target != current, target.name+' is already live'
            print(f'Rolling back {current.name} -> {target.name}', flush=True)
            activate(target, kind='rollback', force='--force' in options, prune_after=prune_after)
        return
    if not arguments:
        with deploy_lock():
            prune(dry_run='--dry-run' in options)
        return
    release = Path(arguments[0]).resolve()
    assert release.parent == BASE and release.is_dir(), 'Not a release directory'
    if '--check' in options:
        health(workspaces_for(release), release)
        return
    activate(release, force='--force' in options, prune_after=prune_after)

if __name__ == '__main__': main()
