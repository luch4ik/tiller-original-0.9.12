"""Narrow private-service deployment. Does not touch shared ai-proxy."""
raise SystemExit('Retired private fork deployment. Use node scripts/deploy-shared.mjs.')
import difflib
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parents[1]
base = ['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary']
def ssh(command): return subprocess.check_output(base+[command],text=True,timeout=40)
def patch(path, content):
    old = ssh('test ! -f '+path+' || cat '+path)
    if old == content: return
    diff = ''.join(difflib.unified_diff(old.splitlines(True),content.splitlines(True),fromfile=path if old else '/dev/null',tofile=path))
    subprocess.run(base+['cd / && /usr/local/bin/apply_patch'],input=diff,text=True,check=True,timeout=40)
def insert(text, old, new):
    if new in text: return text
    assert text.count(old)==1, 'Unexpected source; inspect before patching'
    return text.replace(old,new,1)
for name in ['private-audio.mjs','private-music.mjs','music-recognize.py']:
    patch('/opt/tiller-gf/'+name,(root/'docs/ops'/name).read_text())
for name in ['isolation.ts','music.ts']:
    patch('/opt/tiller-gf/server/src/'+name,(root/'server/src'/name).read_text())
broker = ssh('cat /opt/tiller-gf/model-broker.mjs')
broker = insert(broker, "import {privateAudio}", "import {privateMusic} from './private-music.mjs';\nimport {privateAudio}".replace('\\n','\n'))
broker = insert(broker, 'const audio=privateAudio(cfg);', 'const audio=privateAudio(cfg);\nconst music=privateMusic();'.replace('\\n','\n'))
broker = insert(broker, 'if(await audio(req,res))return;', 'if(await audio(req,res))return;\n  if(await music(req,res))return;'.replace('\\n','\n'))
patch('/opt/tiller-gf/model-broker.mjs',broker)
index=ssh('cat /opt/tiller-gf/server/src/index.ts')
index=insert(index, "import { UploadStore } from './uploads.js';", "import { UploadStore } from './uploads.js';\nimport { recognizeMusic } from './music.js';".replace('\\n','\n'))
local=(root/'server/src/index.ts').read_text()
start=local.index("app.post('/api/music/recognize'")
end=local.index('function sttCatalogue()',start)
# This instance always uses its authenticated private broker. Replace the
# bounded handler on repeat runs instead of appending another route.
handler=local[start:end].replace(
    'await (ISOLATED ? recognizeMusic(PROXY_URL, req.body) : recognizeOwnerMusic(req.body))',
    'await recognizeMusic(PROXY_URL, req.body)',
)
assert 'recognizeOwnerMusic' not in handler
marker="app.post('/api/music/recognize'"
assert index.count(marker) <= 1, 'Duplicate music handlers; inspect before patching'
if marker in index:
    remote_start=index.index(marker)
    remote_end=index.index('function sttCatalogue()',remote_start)
    index=index[:remote_start]+handler+index[remote_end:]
else:
    index=insert(index,'function sttCatalogue()',handler+'function sttCatalogue()')
old='      const result = await transcribe(PROXY_URL, req.body, name, model);'
start=local.index("      const language = typeof req.query.language")
end=local.index('      res.json({ ...result, model });',start)
index=insert(index,old,local[start:end].rstrip())
patch('/opt/tiller-gf/server/src/index.ts',index)
studio=ssh('cat /opt/tiller-gf/server/src/studio.ts')
old="  model?: string,\n): Promise<{ text: string }>".replace('\\n','\n')
new="  model?: string,\n  language?: string,\n): Promise<{ text: string }>".replace('\\n','\n')
studio=insert(studio,old,new)
studio=insert(studio,"  form.append('model', model || 'whisper-large-v3');","  form.append('model', model || 'whisper-large-v3');\n  if (language) form.append('language', language);".replace('\\n','\n'))
patch('/opt/tiller-gf/server/src/studio.ts',studio)
ssh('node --check /opt/tiller-gf/model-broker.mjs && node --check /opt/tiller-gf/private-music.mjs && /opt/tiller-music/bin/python -m py_compile /opt/tiller-gf/music-recognize.py')
ssh('systemctl restart tiller-gf-model.service tiller-gf.service')
print(ssh('systemctl is-active tiller-gf-model.service tiller-gf.service'))
