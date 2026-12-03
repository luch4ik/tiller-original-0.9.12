import importlib.util
import base64
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
from types import SimpleNamespace
import unittest
spec = importlib.util.spec_from_file_location('delivery', Path(__file__).with_name('hermes-background-delivery.py'))
d = importlib.util.module_from_spec(spec); spec.loader.exec_module(d)
class DeliveryTests(unittest.TestCase):
    def test_delivery_retry_is_idempotent_and_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory) / '.hermes'; home.mkdir()
            dbfile = home / 'state.db'
            with sqlite3.connect(dbfile) as c:
                c.execute('CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,platform_message_id TEXT,content TEXT)')
            def append(chat, role, content, finish_reason, platform_message_id):
                with sqlite3.connect(dbfile) as c:
                    return c.execute('INSERT INTO messages(session_id,platform_message_id,content) VALUES(?,?,?)',(chat,platform_message_id,content)).lastrowid
            db = SimpleNamespace(db_path=dbfile,get_session=lambda chat: {'source':'tiller'} if chat=='mine' else None,append_message=append)
            process = SimpleNamespace(_lock=threading.Lock(),output_buffer='complete')
            status = {'status':'running'}
            registry = SimpleNamespace(poll=lambda _: status,get=lambda _:process)
            self.assertTrue(d.register(home,'proc_abc','mine'))
            self.assertFalse(d.register(home,'proc_abc','other'))
            d.tick(home,registry,db,lambda x:x)
            rowfile=home/'tiller-background-jobs/proc_abc.json'
            self.assertEqual(json.loads(rowfile.read_text())['state'],'running')
            status.update(status='exited',exit_code=0)
            d.tick(home,registry,db,lambda x:x)
            row=json.loads(rowfile.read_text());row['state']='ready';d.atomic(rowfile,row)
            d.tick(home,registry,db,lambda x:x)
            with sqlite3.connect(dbfile) as c:self.assertEqual(c.execute('SELECT COUNT(*) FROM messages').fetchone()[0],1)
            self.assertFalse(d.register(home,'../../bad','mine'))
    def test_media_rejects_foreign_files_and_symlink_escape(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);home=root/'mine/.hermes';home.mkdir(parents=True)
            media=root/'mine/served-files';media.mkdir();video=media/'video.mp4';video.write_bytes(b'video')
            foreign=root/'other.mp4';foreign.write_bytes(b'private');(media/'escape.mp4').symlink_to(foreign)
            refs=d.media_refs(home,str(video)+' '+str(media/'escape.mp4'),'proc_abc')
            self.assertEqual(len(refs),1);self.assertTrue(refs[0].startswith('[Video](/hermes-media/'))
            encoded=refs[0].split('/hermes-media/')[1].split('.mp4')[0]
            self.assertIn('/cache/videos/background/',base64.urlsafe_b64decode(encoded+'='*(-len(encoded)%4)).decode())
if __name__=='__main__':unittest.main()
