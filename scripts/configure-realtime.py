"""Run on VPS after installing companion. Secret-bearing patches stay captured."""
import difflib
import json
from pathlib import Path
import secrets
import subprocess

def patch(path, text):
    target = Path(path)
    old = target.read_text() if target.exists() else ''
    parts = difflib.unified_diff(old.splitlines(True), text.splitlines(True),
        fromfile=path.lstrip('/') if target.exists() else '/dev/null', tofile=path.lstrip('/'))
    newline = chr(10)
    marker = chr(92)+' No newline at end of file'+newline
    diff = ''.join(line if line.endswith(newline) else line+newline+marker for line in parts)
    if diff:
        result = subprocess.run(['/usr/local/bin/apply_patch'], input=diff, text=True, capture_output=True, cwd='/')
        if result.returncode: raise RuntimeError('Configuration patch failed; details suppressed')

def env_patch(path, values):
    lines = Path(path).read_text().splitlines()
    lines = [line for line in lines if line.split('=',1)[0] not in values]
    patch(path, '\n'.join(lines + [key+'='+value for key,value in values.items()])+'\n')

if __name__ == '__main__':
    token_path = Path('/etc/tiller-realtime/auth.token')
    token_path.parent.mkdir(mode=0o700, exist_ok=True)
    token = token_path.read_text().strip() if token_path.exists() else secrets.token_urlsafe(36)
    patch(str(token_path), token+'\n'); token_path.chmod(0o600)
    models = 'gpt-realtime,gpt-realtime-mini,gpt-realtime-2.1'
    env_patch('/etc/tiller/env', {'TILLER_REALTIME_URL':'http://127.0.0.1:9094/v1','TILLER_REALTIME_KEY':token,'TILLER_REALTIME_MODELS':models})
    cfg_path = '/etc/tiller-gf/model.json'
    cfg = json.loads(Path(cfg_path).read_text())
    cfg.update(realtimeUrl='http://127.0.0.1:9094',realtimeKey=token)
    patch(cfg_path, json.dumps(cfg,indent=2)+'\n')
    # The namespace bridge replaces this dummy header with its own broker key.
    env_patch('/etc/tiller-gf/private.env', {'TILLER_REALTIME_URL':'http://127.0.0.1:8663/v1','TILLER_REALTIME_KEY':'namespace-broker','TILLER_REALTIME_MODELS':models})
    print('Realtime configured for VPS owner and isolated GF; credentials suppressed.')
