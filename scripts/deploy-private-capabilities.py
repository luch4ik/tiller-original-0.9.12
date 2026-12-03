"""Narrow private feature deployment; preserves independent edits and secrets."""
raise SystemExit('Retired private fork deployment. Use node scripts/deploy-shared.mjs; workspace permissions are separate configuration.')
import difflib
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parents[1]
base = ['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary']
def ssh(cmd): return subprocess.check_output(base+[cmd], text=True, timeout=40)
def patch(target, new):
    old = ssh('test ! -f '+target+' || cat '+target)
    if old == new: return
    diff = ''.join(difflib.unified_diff(old.splitlines(True),new.splitlines(True),fromfile=target if old else '/dev/null',tofile=target))
    result = subprocess.run(base+['cd / && /usr/local/bin/apply_patch'],input=diff,text=True,capture_output=True,timeout=40)
    if result.returncode: raise RuntimeError('Patch failed: '+target)
    print('Updated',target)
def insert(text, old, new):
    if new in text: return text
    assert text.count(old) == 1, 'Deployed source differs; inspect before editing'
    return text.replace(old,new,1)
for name in ['isolation.ts','clarifyAttachments.ts','realtime.ts']:
    patch('/opt/tiller-gf/server/src/'+name,(root/'server/src'/name).read_text())
index = ssh('cat /opt/tiller-gf/server/src/index.ts')
index = insert(index,"import { UploadStore } from './uploads.js';", "import { UploadStore } from './uploads.js';\nimport { clarifyInput, localClarifyAnswer } from './clarifyAttachments.js';\nimport { registerRealtime } from './realtime.js';")
index = insert(index,"// The private runtime can reach only this narrow broker, never owner APIs.","registerRealtime(app, requireAuth);\n// The private runtime can reach only this narrow broker, never owner APIs.")
local = (root/'server/src/index.ts').read_text()
start = "app.post('/api/clarifies/:id'"
end = "\napp.post('/api/approvals/:id'"
local_start = local.index(start)
local_end = local.index(end, local_start)
remote_start = index.index(start)
remote_end = index.index(end, remote_start)
index = index[:remote_start]+local[local_start:local_end]+index[remote_end:]
guard = "  if (ISOLATED && (provider !== 'hermes' || !(id === 'hermes-agent' || id === HERMES_MODEL ||\n      (process.env.TILLER_ISOLATED_FULL_MODELS === '1' && id.startsWith('tiller-proxy::'))))) {\n    res.status(403).json({ error: 'Only private Hermes model checks are available.' }); return;\n  }"
index = insert(index,"  const provider = req.body?.provider ?? null;", "  const provider = req.body?.provider ?? null;\n"+guard)
index = insert(index,"  app.use(express.static(dist));", "  // Shared release artifacts must not come from the private app's old snapshot.\n  for (const artifact of ['tiller-native.json', 'tiller-native.apk', 'voice.html', 'voice.js']) {\n    app.get('/' + artifact, (_req, res) => res.sendFile(artifact, { root: '/opt/tiller/dist' }));\n  }\n  app.use(express.static(dist));")
patch('/opt/tiller-gf/server/src/index.ts',index)
for name in ['voice.html', 'voice.js']:
    patch('/opt/tiller/dist/'+name,(root/'web/public'/name).read_text())
hermes = ssh('cat /opt/tiller-gf/server/src/hermes.ts')
local_hermes = (root/'server/src/hermes.ts').read_text()
begin = '      if (process.env.TILLER_ISOLATED_CHAT'
finish = "      const response = await fetch(HERMES_URL + '/up/'"
block = local_hermes[local_hermes.index(begin):local_hermes.index(finish)]
hermes = insert(hermes, finish, block+finish)
patch('/opt/tiller-gf/server/src/hermes.ts',hermes)
remote = r'''import pathlib,yaml,difflib,subprocess
p=pathlib.Path('/home/tiller-gf/.hermes/config.yaml')
old=p.read_text(); c=yaml.safe_load(old)
toolsets=['memory','clarify','vision','session_search','skills','todo']
c['toolsets']=toolsets
c.setdefault('platform_toolsets',{})['api_server']=toolsets
c.setdefault('memory',{}).update({'memory_enabled':True,'user_profile_enabled':True,'nudge_interval':10,'flush_min_turns':6})
new=yaml.safe_dump(c,allow_unicode=True,sort_keys=False)
if old != new:
 diff=''.join(difflib.unified_diff(old.splitlines(True),new.splitlines(True),fromfile=str(p),tofile=str(p)))
 r=subprocess.run(['/usr/local/bin/apply_patch'],input=diff,text=True,capture_output=True,cwd='/')
 assert r.returncode==0,'Private config patch failed'
print('Private toolsets configured: '+', '.join(toolsets))
'''
result = subprocess.run(base+['python3 -'],input=remote,text=True,capture_output=True,timeout=40)
assert result.returncode == 0, 'Private config update failed'
print(result.stdout.strip())
print('Staged. Restart private Tiller only after checking for active runs.')
