"""Send a synthetic fixture through public private-Tiller STT; no ambient audio."""
import pathlib
import subprocess
import sys

REMOTE = r'''
import base64, hashlib, hmac, json, pathlib, secrets, shlex, sys, time, urllib.request, urllib.error
env = {}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        k,v = line.split('=',1)
        env[k] = shlex.split(v)[0] if v else ''
payload = 'ts1.' + str(int(time.time()*1000)+300000) + '.' + secrets.token_urlsafe(18)
signature = base64.urlsafe_b64encode(hmac.new(env['TILLER_TOKEN'].encode(), payload.encode(), hashlib.sha256).digest()).decode().rstrip('=')
token = payload+'.'+signature
base = 'https://gf.example.invalid'
headers = {'Authorization':'Bearer '+token}
def request(path, data=None):
    started=time.monotonic()
    req=urllib.request.Request(base+path, data=data, headers={**headers,'Content-Type':'application/octet-stream'})
    try:
        with urllib.request.urlopen(req,timeout=145) as res:
            body=json.load(res)
            print(json.dumps({'path':path,'status':res.status,'seconds':round(time.monotonic()-started,2),'result':body}),flush=True)
    except urllib.error.HTTPError as error:
        print(json.dumps({'path':path,'status':error.code,'seconds':round(time.monotonic()-started,2)}),flush=True)
        raise SystemExit(1)
request('/api/studio/stt-models')
request('/api/stt?name=tiller-synthetic-speech.mp3',sys.stdin.buffer.read())
'''
fixture = pathlib.Path(sys.argv[1])
result = subprocess.run(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+__import__('shlex').quote(REMOTE)], input=fixture.read_bytes(), timeout=170)
sys.exit(result.returncode)
