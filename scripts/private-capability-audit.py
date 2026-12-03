"""Run on the new VPS. Report configuration metadata, never credentials."""
import json
import pathlib
import yaml
for label, home in [('private','/home/tiller-gf/.hermes'),('owner','/root/.hermes')]:
    config=yaml.safe_load((pathlib.Path(home)/'config.yaml').read_text())
    model=config.get('model',{})
    print(json.dumps({'instance':label,'model':{k:model.get(k) for k in ['default','provider']},
        'toolsets':config.get('toolsets'),'platform_toolsets':config.get('platform_toolsets'),
        'platforms':{k:{field:value.get(field) for field in ['enabled','toolsets','disabled_tools']} for k,value in config.get('platforms',{}).items() if isinstance(value,dict)},
        'plugins':config.get('plugins'),'memory':config.get('memory'),
        'skill_count':len(list((pathlib.Path(home)/'skills').glob('**/SKILL.md')))},default=str))
