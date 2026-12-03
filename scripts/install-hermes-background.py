"""Stage durable API receipts. No service restart."""
import difflib
from pathlib import Path
import subprocess
host = ['ssh', '-o', 'BatchMode=yes', 'example-vps-secondary']
base = '/usr/local/lib/hermes-agent/'
nl = chr(10)
def patch(file, transform):
    target = base + file
    old = subprocess.check_output(host + ['test ! -f ' + target + ' || cat ' + target], text=True)
    new = transform(old)
    if new == old: return
    diff = ''.join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=target if old else '/dev/null', tofile=target))
    result = subprocess.run(host + ['cd / && /usr/local/bin/apply_patch'], input=diff, capture_output=True, text=True)
    assert result.returncode == 0, 'Patch failed: ' + file
    print('Staged ' + file)

def terminal(text):
    if 'tiller_background.register' in text: return text
    anchor = '                # Set watch patterns for output monitoring' + nl
    assert text.count(anchor) == 1
    snippet = '''                # Durable API receipt delivery is not a model wake-up.
                if background:
                    from gateway.session_context import get_session_env
                    if get_session_env("HERMES_SESSION_PLATFORM", "") == "api_server":
                        from gateway import tiller_background
                        from hermes_constants import get_hermes_home
                        if tiller_background.register(get_hermes_home(), proc_session.id, get_session_env("HERMES_SESSION_CHAT_ID", "")):
                            result_data.pop("notify_unsupported", None)
                            result_data["completion_delivery"] = "durable_original_conversation"
                            result_data["notify_on_complete"] = True
                            result_data["hint"] = "Tiller tracks this process after the turn ends and files completion or failure in this conversation. Do not resubmit it. Process completion alone does not prove upstream job completion."

'''
    return text.replace(anchor, snippet + anchor)

def api(text):
    if 'async def _tiller_background_loop(' in text: return text
    anchor = '    async def disconnect(self) -> None:' + nl
    assert text.count(anchor) == 1
    snippet = '''    async def _tiller_background_loop(self):
        from gateway.tiller_background import tick
        from hermes_constants import get_hermes_home
        from tools.process_registry import process_registry, _redact_process_result
        while self._runner is not None:
            try:
                db = await self._ensure_session_db_async()
                if db is not None:
                    await asyncio.to_thread(tick, get_hermes_home(), process_registry, db, _redact_process_result)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("Background receipt retry pending")
            await asyncio.sleep(5)

'''
    text = text.replace(anchor, snippet + anchor)
    anchor = '            self._mark_connected()' + nl
    assert text.count(anchor) == 1
    text = text.replace(anchor, '            self._tiller_background_task = asyncio.create_task(self._tiller_background_loop())' + nl + anchor)
    anchor = '        self._mark_disconnected()' + nl
    assert text.count(anchor) == 1
    cleanup = '''        task = getattr(self, "_tiller_background_task", None)
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
'''
    return text.replace(anchor, cleanup + anchor)

patch('gateway/tiller_background.py', lambda _: Path(__file__).with_name('hermes-background-delivery.py').read_text())
patch('tools/terminal_tool.py', terminal)
patch('gateway/platforms/api_server.py', api)
subprocess.run(host + ['cd ' + base + ' && venv/bin/python -m py_compile gateway/tiller_background.py tools/terminal_tool.py gateway/platforms/api_server.py'], check=True)
print('Compilation passed; gateway activation NOT performed.')
