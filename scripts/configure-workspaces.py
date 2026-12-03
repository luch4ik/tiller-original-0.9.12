"""Stage identity and tool config for all registered workspaces; no restarts."""
import importlib.util
import json
from pathlib import Path
import yaml

spec=importlib.util.spec_from_file_location('patcher',Path(__file__).with_name('configure-realtime.py'))
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
registry=Path('/etc/tiller/workspaces.json')
if not registry.exists():registry=Path('/opt/tiller-releases/current/docs/ops/workspaces.json')
for w in json.loads(registry.read_text())['workspaces']:
    p.env_patch(w['env'],{'TILLER_WORKSPACE_ID':w['id'],'TILLER_WORKSPACE_NAME':w['id']})
    if not w.get('socket'):continue
    target=Path(w['home'])/'.hermes/config.yaml'
    config=yaml.safe_load(target.read_text())
    for tools in [config.setdefault('toolsets',[]),config.setdefault('platform_toolsets',{}).setdefault('api_server',[])]:
        if 'tiller_private' not in tools:tools.append('tiller_private')
    p.patch(str(target),yaml.safe_dump(config,allow_unicode=True,sort_keys=False))
    print(w['id']+': workspace identity and scoped web/document tools configured')
