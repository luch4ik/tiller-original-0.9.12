"""Narrow, repeatable VPS patch for clarify cancellation and run ownership."""
import difflib
import pathlib
import subprocess

base = ['ssh', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', 'example-vps-secondary']
target = '/usr/local/lib/hermes-agent/gateway/platforms/api_server.py'
old = subprocess.check_output(base + ['cat ' + target], text=True)
new = old
def replace(before, after):
    global new
    if after in new:
        return
    assert new.count(before) == 1, 'Source changed: inspect patch anchor'
    new = new.replace(before, after, 1)

replace('if status.get("status") in {"queued", "running", "waiting_for_approval", "stopping"}',
        'if status.get("status") in {"queued", "running", "waiting_for_approval", "waiting_for_clarify", "stopping"}')
replace('''                    timeout = _clarify_mod.get_clarify_timeout()
                    response = _clarify_mod.wait_for_response(''', '''                    # Stop may race with registration on this worker thread.
                    # Clearing after registration covers stop-before-register;
                    # the stop handler covers stop-after-register.
                    if run_id in self._stopping_run_ids:
                        _clarify_mod.clear_session(approval_session_key)
                        return "[run stopped]"
                    timeout = _clarify_mod.get_clarify_timeout()
                    response = _clarify_mod.wait_for_response(''')
replace('''            from tools.clarify_gateway import resolve_gateway_clarify

            resolved = resolve_gateway_clarify(clarify_id, response_text)''', '''            from tools.clarify_gateway import resolve_gateway_clarify

            resolved = resolve_gateway_clarify(
                clarify_id, response_text, session_key=approval_session_key
            )''')
replace('''        return web.json_response({"run_id": run_id, "status": "stopping"})''', '''        # Interrupt flags alone cannot wake a blocking clarify Event.
        approval_session_key = self._run_approval_sessions.get(run_id)
        if approval_session_key:
            from tools.clarify_gateway import clear_session
            clear_session(approval_session_key)

        return web.json_response({"run_id": run_id, "status": "stopping"})''')

def patch(path, before, after):
    if before == after:
        return
    diff = ''.join(difflib.unified_diff(before.splitlines(True), after.splitlines(True), fromfile=path if before else '/dev/null', tofile=path))
    result = subprocess.run(base + ['cd / && /usr/local/bin/apply_patch'], input=diff, text=True, capture_output=True)
    assert result.returncode == 0, 'Patch failed: ' + path
    print('Patched', path)

patch(target, old, new)
target = '/usr/local/lib/hermes-agent/tools/clarify_gateway.py'
old = subprocess.check_output(base + ['cat ' + target], text=True)
new = old
replace('def resolve_gateway_clarify(clarify_id: str, response: str) -> bool:',
        'def resolve_gateway_clarify(clarify_id: str, response: str, *, session_key: Optional[str] = None) -> bool:')
replace('''        if entry is None:
            return False
    entry.response = str(response) if response is not None else ""
    entry.event.set()
    return True''', '''        if entry is None or (session_key is not None and entry.session_key != session_key):
            return False
        entry.response = str(response) if response is not None else ""
        entry.event.set()
        return True''')
patch(target, old, new)
tests = pathlib.Path(__file__).with_name('hermes-clarify-stop-tests.py').read_text()
test_target = '/usr/local/lib/hermes-agent/tests/gateway/test_tiller_clarify_stop.py'
existing = subprocess.check_output(base + ['test ! -f ' + test_target + ' || cat ' + test_target], text=True)
patch(test_target, existing, tests)
print('Source staged. No services restarted.')
