"""Move only Tiller's legacy fallback A record to the verified new VPS."""
import json
import pathlib
import urllib.request

env = dict(line.split('=', 1) for line in pathlib.Path('/etc/caddy/env').read_text().splitlines() if '=' in line and not line.startswith('#'))
key = env['CF_API_TOKEN'].strip().strip('"').strip("'")
def api(path, method='GET', body=None):
    request = urllib.request.Request('https://api.cloudflare.com/client/v4/'+path,
        data=json.dumps(body).encode() if body is not None else None, method=method,
        headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
    with urllib.request.urlopen(request, timeout=20) as response: result=json.load(response)
    if not result.get('success'): raise RuntimeError('DNS API rejected request')
    return result['result']
zones=api('zones?name=legacy.example.invalid')
assert len(zones)==1, 'Expected exact zone'
route='zones/'+zones[0]['id']+'/dns_records'
records=api(route+'?type=A&name=tiller-vps.legacy.example.invalid')
assert len(records)==1, 'Expected exact A record'
record=records[0]
assert record['content'] in ('192.0.2.101','192.0.2.100'), 'Unexpected target; inspect first'
if record['content']!='192.0.2.100':
    api(route+'/'+record['id'],'PATCH',{'content':'192.0.2.100'})
assert api(route+'/'+record['id'])['content']=='192.0.2.100'
print('Verified tiller-vps.legacy.example.invalid A -> 192.0.2.100')
