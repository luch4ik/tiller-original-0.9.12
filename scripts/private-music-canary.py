"""Synthetic silence verifies music transport without sharing personal audio."""
import io
import json
import shlex
import subprocess
import wave
audio=io.BytesIO()
with wave.open(audio,'wb') as clip:
    clip.setnchannels(1);clip.setsampwidth(2);clip.setframerate(16000)
    clip.writeframes(bytes(16000*2*4))
remote="""
import importlib.util,json,sys,urllib.request,urllib.error
s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
w=next(w for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces'] if w['id']=='gf')
r=urllib.request.Request('https://gf.example.invalid/api/music/recognize',data=sys.stdin.buffer.read(),headers={'Authorization':'Bearer '+m.credential(w),'Content-Type':'application/octet-stream'})
try:
 with urllib.request.urlopen(r,timeout=55) as response:
  body=json.load(response);print(json.dumps({'http':response.status,'no_match':body.get('title') is None,'shape_valid':set(body)<=set(['title','artist'])}))
except urllib.error.HTTPError as error:
 print(json.dumps({'http':error.code,'music_transport':False}));sys.exit(1)
"""
result=subprocess.run(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+shlex.quote(remote)],input=audio.getvalue(),timeout=65)
raise SystemExit(result.returncode)
