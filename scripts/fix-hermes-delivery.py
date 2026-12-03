"""Install narrowly scoped durable API delivery. Does not restart services."""
import difflib
import subprocess
from pathlib import Path
host = ['ssh', 'example-vps']
base = '/usr/local/lib/hermes-agent/'
def patch(file, transform):
    target = base+file
    old = subprocess.check_output(host+['test ! -f '+target+' || cat '+target], text=True)
    new = transform(old)
    if old == new: return
    diff = ''.join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=target if old else '/dev/null', tofile=target))
    result = subprocess.run(host+['cd / && /usr/local/bin/apply_patch'], input=diff, text=True, capture_output=True)
    assert result.returncode == 0, 'Patch failed: '+file
    print('Patched',file)
def api(text):
    route = '            ("POST", "/v1/runs", self._handle_runs),'
    if 'self._handle_deliveries),' not in text:
        assert text.count(route) == 1
        text = text.replace(route, '            ("GET", "/v1/deliveries", self._handle_deliveries),\n'+route)
    marker = '        return SendResult(success=False, error="API server uses HTTP request/response, not send()")'
    if marker in text:
        start = text.index('        """\n        Not used — HTTP request/response cycle handles delivery directly.')
        end = text.index(marker, start)+len(marker)+1
        text = text[:start]+Path(__file__).with_name('hermes-delivery-send.py').read_text()+text[end:]
    anchor = '    async def _handle_steer_run('
    if 'async def _handle_deliveries(' not in text:
        assert text.count(anchor) == 1
        text = text.replace(anchor,Path(__file__).with_name('hermes-delivery-handler.py').read_text()+'\n'+anchor)
    return text
patch('gateway/platforms/api_server.py', api)
patch('tests/gateway/test_tiller_delivery.py', lambda _: Path(__file__).with_name('hermes-delivery-tests.py').read_text())
