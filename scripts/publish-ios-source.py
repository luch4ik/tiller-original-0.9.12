"""Validate a built IPA and stage a SideStore source. No signing credentials."""
import argparse
import hashlib
import json
import pathlib
import plistlib
import re
import shutil
import zipfile
from datetime import datetime, timezone

parser = argparse.ArgumentParser()
parser.add_argument('ipa', type=pathlib.Path)
parser.add_argument('--output', type=pathlib.Path, required=True)
parser.add_argument('--base', default='https://tiller.example.invalid/ios')
args=parser.parse_args()
assert args.base.startswith('https://')
with zipfile.ZipFile(args.ipa) as archive:
    assert archive.testzip() is None, 'Corrupt IPA'
    candidates=[n for n in archive.namelist() if n.startswith('Payload/') and n.count('/')==2 and n.endswith('.app/Info.plist')]
    assert len(candidates)==1, 'Expected one app'
    info=plistlib.loads(archive.read(candidates[0]))
assert info['CFBundleIdentifier']=='online.luchik.helm', 'Unexpected bundle identity'
version=info['CFBundleShortVersionString']
build=str(info['CFBundleVersion'])
assert re.fullmatch(r'[0-9]+(?:\.[0-9]+){0,2}', version), 'Invalid version'
assert build.isdigit(), 'Invalid build'
name='Tiller-'+version+'-'+build+'.ipa'
url=args.base.rstrip('/')+'/'+name
size=args.ipa.stat().st_size
with args.ipa.open('rb') as stream: sha=hashlib.file_digest(stream,'sha256').hexdigest()
release={'version':version,'buildVersion':build,'date':datetime.now(timezone.utc).isoformat(),'downloadURL':url,'size':size,'sha256':sha,'minOSVersion':info.get('MinimumOSVersion','16.0'),'localizedDescription':'Voice conversation, multilingual speech, music recognition, and assistant shortcuts. Device QA pending.'}
privacy=[{'name':k[2:-len('UsageDescription')],'usageDescription':v} for k,v in info.items() if k.startswith('NS') and k.endswith('UsageDescription')]
source={'name':'Tiller','identifier':'online.luchik.tiller.source','sourceURL':args.base.rstrip('/')+'/source.json','apps':[{'name':'Tiller','bundleIdentifier':'online.luchik.helm','developerName':'Luchik','localizedDescription':'Private Hermes chat and foreground voice assistant.','iconURL':args.base.rstrip('/')+'/icon.png','versions':[release],'appPermissions':{'entitlements':[],'privacy':privacy}}],'news':[]}
args.output.mkdir(parents=True,exist_ok=True)
icon=pathlib.Path(__file__).resolve().parents[1]/'mobile/iosApp/iosApp/Assets.xcassets/AppIcon.appiconset/helm-1024.png'
shutil.copy2(icon,args.output/'icon.png')
shutil.copy2(args.ipa,args.output/name)
(args.output/'source.json').write_text(json.dumps(source,ensure_ascii=False,indent=2))
(args.output/'latest.json').write_text(json.dumps({'versionCode':int(build),'versionName':version,'sha256':sha,'size':size,'downloadURL':url},indent=2))
print(json.dumps({'file':name,'version':version,'build':build,'sha256':sha,'size':size}))
