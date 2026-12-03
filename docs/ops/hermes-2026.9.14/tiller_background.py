"""Durable API terminal receipts; no model turn, command replay or credential storage."""
import fcntl
import base64
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sqlite3
import time
import urllib.request


def poll_process(registry, process_id):
    if os.environ.get('TILLER_ISOLATED_CHAT') != '1':
        return registry.poll(process_id)
    # Private execution stays behind its own broker/jail, never owner terminal.
    request = urllib.request.Request('http://127.0.0.1:8663/v1/private/code', data=json.dumps({'action':'poll','session_id':process_id}).encode(), headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(request, timeout=8) as response:
        row = json.load(response)
    if row.get('error'): raise RuntimeError('Private job temporarily unavailable')
    return {'status':row.get('status'), 'exit_code':row.get('exitCode'), 'output':row.get('stdout','') + ('\n'+row['stderr'] if row.get('stderr') else '')}


def atomic(file, data):
    temporary = file.with_suffix('.next')
    temporary.write_text(json.dumps(data, ensure_ascii=False))
    temporary.chmod(0o600)
    temporary.replace(file)


def acknowledge_process(process_id):
    if os.environ.get('TILLER_ISOLATED_CHAT') != '1': return
    request = urllib.request.Request('http://127.0.0.1:8663/v1/private/code', data=json.dumps({'action':'acknowledge','session_id':process_id}).encode(), headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(request, timeout=8) as response:
        json.load(response)


def register(home, process_id, chat_id):
    if not re.fullmatch(r'proc_[a-f0-9]+', process_id or ''):
        return False
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', chat_id or ''):
        return False
    directory = Path(home) / 'tiller-background-jobs'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    file = directory / (process_id + '.json')
    # Same tracked process can never be reassigned to another conversation.
    try:
        with file.open('x') as stream:
            os.chmod(file, 0o600)
            json.dump({'process_id': process_id, 'chat_id': chat_id, 'created': time.time(), 'state': 'running'}, stream)
    except FileExistsError:
        return json.loads(file.read_text()).get('chat_id') == chat_id
    return True


def media_refs(home, output, process_id):
    """Only local regular media under this workspace; never fetch output URLs."""
    home = Path(home).resolve()
    roots = [home / 'cache/images', home / 'cache/videos', home.parent / 'served-files']
    refs = []
    for name in re.findall(r'(?<![A-Za-z0-9])(/[A-Za-z0-9_./-]+\.(?:mp4|webm|mov|png|jpg|jpeg|webp))', output):
        file = Path(name)
        try:
            resolved = file.resolve(strict=True)
            if not any(resolved.is_relative_to(root) for root in roots):
                continue
            if not resolved.is_file() or not 0 < resolved.stat().st_size <= 64_000_000:
                continue
            video = resolved.suffix.lower() in {'.mp4', '.webm', '.mov'}
            destination = home / 'cache' / ('videos' if video else 'images') / 'background'
            destination.mkdir(mode=0o700, parents=True, exist_ok=True)
            target = destination / (process_id + '-' + hashlib.sha256(str(resolved).encode()).hexdigest()[:12] + resolved.suffix.lower())
            if not target.exists():
                temporary = target.with_suffix(target.suffix + '.part')
                shutil.copyfile(resolved, temporary)
                temporary.chmod(0o600)
                temporary.replace(target)
            ref = '/hermes-media/' + base64.urlsafe_b64encode(str(target).encode()).decode().rstrip('=') + target.suffix
            refs.append(('[' + ('Video' if video else 'Image') + '](') + ref + ')')
        except OSError:
            continue
        if len(refs) == 6:
            break
    return list(dict.fromkeys(refs))


def tick(home, registry, db, redact):
    directory = Path(home) / 'tiller-background-jobs'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / '.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        for file in sorted(directory.glob('proc_*.json')):
            try:
                row = json.loads(file.read_text())
                if row.get('state') == 'delivered':
                    if not row.get('acknowledged'):
                        acknowledge_process(row['process_id'])
                        row['acknowledged'] = True; atomic(file, row)
                    continue
                session = db.get_session(row['chat_id'])
                if not session or session.get('source') not in {'api_server', 'tiller'}:
                    continue
                marker = 'tiller-background:' + row['process_id']
                with sqlite3.connect(str(db.db_path), timeout=2) as connection:
                    existing = connection.execute('SELECT id FROM messages WHERE session_id=? AND platform_message_id=? LIMIT 1', (row['chat_id'], marker)).fetchone()
                if existing:
                    row.update(state='delivered', message_id=existing[0]); atomic(file, row); continue
                if 'content' not in row:
                    result = poll_process(registry, row['process_id'])
                    if result.get('status') == 'running':
                        continue
                    process = registry.get(row['process_id'])
                    output = result.get('output', '')
                    if process is not None:
                        with process._lock:
                            output = process.output_buffer[-32000:]
                    safe = redact({'output': output, 'command': result.get('command', '')}).get('output', '')
                    code = result.get('exit_code')
                    if result.get('status') == 'not_found' or code is None:
                        status = 'Tracking was interrupted; completion could not be verified. The command was not restarted.'
                    elif code == 0:
                        status = 'Background process finished (exit 0). This confirms process completion, not the success of every upstream job.'
                    else:
                        status = 'Background process failed (exit ' + str(code) + '). The command was not restarted.'
                    refs = media_refs(home, output, row['process_id'])
                    # Provider URLs may be signed; deliver indexed local media instead.
                    safe = re.sub(r'https?://[^\s<>\"]+', '[remote URL omitted]', safe)
                    row['content'] = '[Background job ' + row['process_id'] + ']\n' + status + ('\n\n' + '\n'.join(refs) if refs else '') + ('\n\nOutput:\n' + safe[-8000:] if safe else '')
                    row['state'] = 'ready'; atomic(file, row)
                message = db.append_message(row['chat_id'], 'assistant', content=row['content'], finish_reason='tiller_delivery', platform_message_id=marker)
                row.update(state='delivered', message_id=message); atomic(file, row)
            except Exception:
                # Durable row remains pending; retry without rerunning the command.
                logging.getLogger(__name__).warning('Background receipt retry pending for %s', file.stem)
                continue
