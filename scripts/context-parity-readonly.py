"""Run on VPS: authenticated capability checks, no consent/data writes."""
import importlib.util
import json
import subprocess
from pathlib import Path
import httpx

root=Path('/opt/tiller-releases/current')
spec=importlib.util.spec_from_file_location('activation',root/'scripts/activate-shared.py')
activation=importlib.util.module_from_spec(spec)
spec.loader.exec_module(activation)
for workspace in json.loads((root/'docs/ops/workspaces.json').read_text())['workspaces']:
    transport=httpx.HTTPTransport(uds=workspace['socket']) if workspace.get('socket') else None
    with httpx.Client(base_url=workspace.get('url','http://localhost'),transport=transport,
                      headers={'Authorization':'Bearer '+activation.credential(workspace)},timeout=10) as client:
        response=client.get('/api/context/status')
        summary={'workspace':workspace['id'],'http':response.status_code}
        if response.is_success:
            status=response.json()
            summary.update(scope=status.get('workspace'),paused=status.get('paused'),
                           enabled=[name for name,grant in status.get('consent',{}).items() if grant.get('sync')],
                           schemas=len(status.get('supportedEvents',[])),encryption=status.get('encryption'))
            # Read-only endpoint validation: no settings or real observations
            # are changed. Invalid input must be rejected before ingestion.
            timeline=client.post('/api/context/timeline',json={'limit':1})
            denied=client.post('/api/context/timeline',json={'workspace':'foreign','limit':1})
            unauth=client.get('/api/context/status',headers={'Authorization':'Bearer invalid'})
            summary.update(timelineHttp=timeline.status_code,foreignScopeRejected=denied.status_code==400,
                           unauthenticatedRejected=unauth.status_code==401)
        print(json.dumps(summary))
    if workspace.get('brokerConfig'):
        cfg=json.loads(Path(workspace['brokerConfig']).read_text())
        with httpx.Client(base_url='http://localhost',transport=httpx.HTTPTransport(uds=workspace['brokerRuntime']+'/model.sock'),
                          headers={'Authorization':'Bearer '+cfg['clientKey']},timeout=15) as broker:
            response=broker.get('/shared/events?since=0&passive=1')
            result={'workspace':workspace['id'],'sharedEventFeedHttp':response.status_code}
            if response.is_success:
                body=response.json();allowed=cfg.get('allowedDeviceIds',[])
                result['allEventsGranted']=all(event.get('deviceId') in allowed for event in body.get('events',[]))
                result['eventCount']=len(body.get('events',[]))
            print(json.dumps(result))
    env=activation.environment(workspace['env'])
    if env.get('TILLER_HERMES_URL') and env.get('TILLER_HERMES_KEY'):
        code="import json,sys,urllib.request;p=json.load(sys.stdin);r=urllib.request.Request(p['url']+'/health/detailed',headers={'Authorization':'Bearer '+p['key']});b=json.load(urllib.request.urlopen(r,timeout=10));print(json.dumps({'reachable':True,'busy':b.get('gateway_busy'),'activeRuns':b.get('readiness',{}).get('checks',{}).get('background_queues',{}).get('active_api_runs')}))"
        command=['python3','-c',code]
        if workspace.get('socket'):
            pid=subprocess.check_output(['systemctl','show','-p','MainPID','--value',workspace['service']],text=True).strip()
            command=['nsenter','-t',pid,'-n']+command
        result=subprocess.run(command,input=json.dumps({'url':env['TILLER_HERMES_URL'],'key':env['TILLER_HERMES_KEY']}),text=True,capture_output=True,timeout=15)
        print(json.dumps({'workspace':workspace['id'],'hermes':json.loads(result.stdout) if result.returncode==0 else {'reachable':False}}))
