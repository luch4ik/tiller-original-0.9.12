"""Narrow source fix; does not restart any service."""
import difflib
import subprocess
base=['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary']
def patch(file, old, new):
    content=subprocess.check_output(base+['cat '+file],text=True,timeout=20)
    if new in content: return
    assert content.count(old)==1, 'Unexpected source; inspect first'
    updated=content.replace(old,new,1)
    delta=''.join(difflib.unified_diff(content.splitlines(True),updated.splitlines(True),fromfile=file,tofile=file))
    subprocess.run(base+['cd / && /usr/local/bin/apply_patch'],input=delta,text=True,check=True,timeout=20)
patch('/usr/local/lib/hermes-agent/agent/auxiliary_client.py',
      '        "does not support",',
      '''        "does not support",
        "doesn't support",''')
patch('/usr/local/lib/hermes-agent/tests/agent/test_unsupported_temperature_retry.py',
      '        "this model does not support temperature",',
      '''        "this model does not support temperature",
        "This model doesn't support the temperature field. Remove temperature and try again.",''')
subprocess.run(base+['cd /usr/local/lib/hermes-agent && venv/bin/python -m pytest tests/agent/test_unsupported_temperature_retry.py tests/agent/test_unsupported_parameter_retry.py -q'],check=True,timeout=90)
