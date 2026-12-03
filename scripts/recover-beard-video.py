"""Recover the existing verified result into its original conversation."""
import base64
import fcntl
from pathlib import Path
import shutil
import sqlite3
import sys
sys.path.insert(0, '/usr/local/lib/hermes-agent')
from hermes_state import SessionDB
source = Path('/root/served-files/beard-tutorial-filtered-seedance25-30s.mp4')
target = Path('/root/.hermes/cache/videos/beard-tutorial-filtered-seedance25-30s.mp4')
assert source.is_file() and source.stat().st_size == 29087110
target.parent.mkdir(parents=True, exist_ok=True)
if not target.exists():
    shutil.copyfile(source, target)
    target.chmod(0o600)
assert target.stat().st_size == source.stat().st_size
ref = '/hermes-media/' + base64.urlsafe_b64encode(str(target).encode()).decode().rstrip('=') + '.mp4'
chat = 'tiller-mu8bi4zz-u509hj'
marker = 'tiller-background:cgt-20260919213518-0qbmw'
db = SessionDB(Path('/root/.hermes/state.db'))
try:
    assert db.get_session(chat).get('source') in {'api_server', 'tiller'}
    with Path('/root/.hermes/beard-delivery.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with sqlite3.connect(str(db.db_path)) as connection:
            exists = connection.execute('SELECT id FROM messages WHERE session_id=? AND platform_message_id=?', (chat, marker)).fetchone()
        if not exists:
            content = 'Your Seedance 2.5 beard tutorial is ready. The existing job completed successfully: 30 seconds, vertical 720p, with audio. No new generation was submitted.' + chr(10)*2 + '[Video]('+ref+')'
            message = db.append_message(chat, 'assistant', content=content, finish_reason='tiller_delivery', platform_message_id=marker)
            print('Delivered existing video; message ID:', message)
        else:
            print('Already delivered; no duplicate.')
finally:
    db.close()
