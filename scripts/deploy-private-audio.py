raise SystemExit('Retired private fork deployment. Use node scripts/deploy-shared.mjs.')
import difflib
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parents[1]
host = 'example-vps-secondary'
def ssh(command):
    return subprocess.check_output(['ssh', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', host, command], text=True, timeout=30)
def patch(target, new):
    old = ssh('test ! -f ' + target + ' || cat ' + target)
    if old == new: return
    diff = ''.join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=target if old else '/dev/null', tofile=target))
    result = subprocess.run(['ssh', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', host, 'cd / && /usr/local/bin/apply_patch'], input=diff, text=True, capture_output=True, timeout=30)
    assert result.returncode == 0, 'Patch failed: ' + target
    print('Updated', target)
patch('/opt/tiller-gf/private-audio.mjs', (root/'docs/ops/private-audio.mjs').read_text())
broker = ssh('cat /opt/tiller-gf/model-broker.mjs')
if "import {privateAudio}" not in broker:
    broker = "import {privateAudio} from './private-audio.mjs';\n" + broker
    broker = broker.replace('const devices=sharedDevices(cfg);', 'const devices=sharedDevices(cfg);\nconst audio=privateAudio(cfg);')
    broker = broker.replace('if(await devices(req,res))return;', 'if(await devices(req,res))return;\n  if(await audio(req,res))return;')
patch('/opt/tiller-gf/model-broker.mjs', broker)
patch('/opt/tiller-gf/server/src/isolation.ts', (root/'server/src/isolation.ts').read_text())
# Patch only speech-related hunks in the deployed entry point. The private
# instance may carry independent changes: do not replace its entire index.ts.
index = ssh('cat /opt/tiller-gf/server/src/index.ts')
replacements = [
    ("import { isolatedEndpoint, isolatedRpc } from './isolation.js';", "import { isolatedEndpoint, isolatedRpc, PRIVATE_STT_MODELS, privateSttModelAllowed } from './isolation.js';"),
    ('function sttCatalogue(): string[] {\n', 'function sttCatalogue(): string[] {\n  if (ISOLATED) return [...PRIVATE_STT_MODELS];\n'),
    ('res.json({ models: sttCatalogue(), default: STT_CHAIN[0] });', 'res.json({ models: sttCatalogue(), default: ISOLATED ? PRIVATE_STT_MODELS[0] : STT_CHAIN[0] });'),
    ('? req.query.model.trim() : STT_CHAIN[0];', '? req.query.model.trim() : (ISOLATED ? PRIVATE_STT_MODELS[0] : STT_CHAIN[0]);'),
    ("if (!model) { res.status(503).json({ error: 'No transcription model configured.' }); return; }", "if (!model) { res.status(503).json({ error: 'No transcription model configured.' }); return; }\n    if (ISOLATED && !privateSttModelAllowed(model)) {\n      res.status(400).json({ error: 'Choose a supported transcription model.', model }); return;\n    }"),
]
for old, new in replacements:
    if new in index: continue
    assert index.count(old) == 1, 'Unexpected deployed STT source; inspect before changing'
    index = index.replace(old, new, 1)
patch('/opt/tiller-gf/server/src/index.ts', index)
ssh('node --check /opt/tiller-gf/private-audio.mjs && node --check /opt/tiller-gf/model-broker.mjs')
ssh('systemctl restart tiller-gf-model.service tiller-gf.service')
print(ssh('systemctl is-active tiller-gf-model.service tiller-gf.service').strip())
