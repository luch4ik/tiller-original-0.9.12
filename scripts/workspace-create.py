"""VPS-only private workspace provisioner. Default: plan; --apply: create.
Pairing link goes to a root-only file, never stdout. Existing identities refuse overwrite.
"""
import argparse
import difflib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import subprocess

RELEASE = Path('/opt/tiller-releases/current')
REGISTRY = Path('/etc/tiller/workspaces.json')
MODEL = 'deepseek-flash'
FALLBACK_MODEL = 'deepseek/deepseek-v4.1-flash-1017'
AUX_TASKS = ('vision','compression','skills_hub','approval','review','mcp','title_generation',
    'memory_query_rewrite','tts_audio_tags','triage_specifier','kanban_decomposer','profile_describer',
    'goal_judge','curator','monitor','background_review','moa_reference','moa_aggregator')

def identity(name, domain):
    if not re.fullmatch(r'[a-z][a-z0-9]{1,15}', name) or name in {'root','owner','gf','admin'}:
        raise ValueError('Choose a new 2–16 character lowercase workspace name')
    # legacy.example.invalid lapsed on 2026-11-17; workspaces live under example.invalid.
    if not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]capsolv[.]es', domain):
        raise ValueError('Domain must be a single subdomain of example.invalid')
    user = 'tiller-'+name
    return dict(id=name,service=user+'.service',env='/etc/'+user+'/private.env',
        socket='/run/'+user+'/tiller.sock',home='/home/'+user,
        brokerService=user+'-model.service',brokerConfig='/etc/'+user+'/model.json',
        brokerRuntime='/run/'+user+'-model',domain=domain)

def units(w):
    user='tiller-'+w['id']; broker=user+'-model'
    service=f'''[Unit]
Description=Tiller private workspace {w['id']}
Requires={broker}.service
After={broker}.service
[Service]
User={user}
Group={user}
EnvironmentFile={w['env']}
RootDirectoryStartOnly=true
ExecStartPre=+/usr/bin/setfacl -m u:caddy:rwx,d:u:caddy:rwx /run/{user}
ExecStart=/usr/bin/node /app/docs/ops/private-launch.mjs
RuntimeDirectory={user}
RuntimeDirectoryMode=0755
RootDirectory=/var/lib/{user}-root
PrivateNetwork=yes
MountAPIVFS=yes
ProtectProc=invisible
ProcSubset=pid
PrivateDevices=yes
PrivateTmp=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
BindReadOnlyPaths=/usr /etc/ssl /etc/ld.so.cache
BindReadOnlyPaths={RELEASE}:/app {w['brokerRuntime']}:/run/model
# The voice bridge listens on a socket, not on loopback: this namespace has no
# route to the host. The `-` keeps the unit starting when the bridge is down.
BindReadOnlyPaths=-/run/tiller-voice-bridge:/run/voice
BindPaths={w['home']} /run/{user}:/run/private
UMask=0007
Restart=on-failure
RestartSec=5
MemoryMax=1400M
TasksMax=128
[Install]
WantedBy=multi-user.target
'''
    model=f'''[Unit]
Description=Tiller private model broker {w['id']}
After=network-online.target
[Service]
Type=exec
User={broker}
Group={user}
SupplementaryGroups={broker}
Environment=TILLER_BROKER_CONFIG={w['brokerConfig']}
Environment=TILLER_BROKER_SOCKET={w['brokerRuntime']}/model.sock
Environment=TILLER_BROKER_STATE={broker}
StateDirectory={broker}
ExecStart=/usr/bin/node {RELEASE}/docs/ops/model-broker.mjs
RuntimeDirectory={broker}
RuntimeDirectoryMode=0750
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=on-failure
[Install]
WantedBy=multi-user.target
'''
    return {w['service']:service,w['brokerService']:model}

def private_config(w, client):
    tools=['memory','clarify','vision','session_search','skills','todo','tiller_private']
    route={'api_key':client,'base_url':'http://127.0.0.1:8663/v1'}
    # Every task, auxiliary ones included, uses the workspace's own broker route.
    aux={task:{'provider':'main','model':MODEL} for task in AUX_TASKS}
    aux['vision']['timeout']=240
    return {'agent':{'max_turns':150,'reasoning_effort':'xhigh'},
        'model':{**route,'default':MODEL,'provider':'tiller-proxy','context_length':200000},
        'providers':{'tiller-proxy':{**route,'api_mode':'chat_completions'}},
        'toolsets':tools,'platform_toolsets':{'api_server':tools},'mcp_servers':{},
        'terminal':{'cwd':w['home']+'/.hermes/workspace'},
        'auxiliary':aux,'fallback_model':None,
        'fallback_providers':[{'provider':'tiller-proxy','model':FALLBACK_MODEL,**route,'api_mode':'chat_completions'}],
        'memory':{'memory_enabled':True,'user_profile_enabled':True,'nudge_interval':10,'flush_min_turns':6}}

def write(path, content, mode=0o600):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    old=path.read_text() if path.exists() else ''
    if old!=content:
        diff=''.join(difflib.unified_diff(old.splitlines(True),content.splitlines(True),fromfile=str(path) if path.exists() else '/dev/null',tofile=str(path)))
        result=subprocess.run(['/usr/local/bin/apply_patch'],input=diff,text=True,capture_output=True,cwd='/')
        if result.returncode:raise RuntimeError('Could not write '+str(path))
    path.chmod(mode)

def run(*args):
    result=subprocess.run(args,text=True,capture_output=True,timeout=90)
    if result.returncode:raise RuntimeError('Command failed: '+args[0]+' (details suppressed)')

def create(w, provider_config):
    import yaml
    if os.geteuid()!=0:raise RuntimeError('Run as root on the VPS')
    os.umask(0o077)
    if not (RELEASE/'docs/ops/private-launch.mjs').exists():raise RuntimeError('Shared release missing')
    registry=json.loads((REGISTRY if REGISTRY.exists() else RELEASE/'docs/ops/workspaces.json').read_text())
    if any(row['id']==w['id'] or row.get('domain')==w['domain'] for row in registry['workspaces']):raise RuntimeError('Workspace already registered')
    user='tiller-'+w['id'];broker=user+'-model';home=Path(w['home'])
    for account in [user,broker]:
        try:pwd.getpwnam(account)
        except KeyError:continue
        raise RuntimeError('Account exists; refusing to overwrite an existing or partial workspace')
    if home.exists() or Path(w['env']).parent.exists():raise RuntimeError('Workspace paths already exist')
    if (Path('/var/lib')/(user+'-root')).exists():raise RuntimeError('Sandbox path already exists')
    if any((Path('/etc/systemd/system')/name).exists() for name in units(w)):
        raise RuntimeError('Service definition already exists')
    caddy=Path('/etc/caddy/Caddyfile');old_caddy=caddy.read_text()
    if w['domain'] in old_caddy:raise RuntimeError('Domain already configured')
    # Only model egress authority is shared. Never clone person data or devices.
    source=json.loads(Path(provider_config).read_text())
    upstream={k:source[k] for k in ['url','upstreamKey']}
    # Shared provider transport, not another person's account connections.
    for field in ['realtimeUrl','realtimeKey']:
        if source.get(field): upstream[field]=source[field]
    client=secrets.token_urlsafe(32);key=secrets.token_urlsafe(32)
    signing=secrets.token_urlsafe(32);pair=secrets.token_urlsafe(24)
    run('useradd','--system','--user-group','--home-dir',str(home),'--create-home','--shell','/usr/sbin/nologin',user)
    run('useradd','--system','--user-group','--no-create-home','--shell','/usr/sbin/nologin',broker)
    account=pwd.getpwnam(user);broker_account=pwd.getpwnam(broker)
    home.chmod(0o700)
    for part in ['.hermes/workspace','.hermes/memories','.hermes/skills','state']:
        (home/part).mkdir(parents=True,exist_ok=True)
    write(home/'model-client.json',json.dumps({'clientKey':client})+'\n')
    write(home/'.hermes/config.yaml',yaml.safe_dump(private_config(w,client)))
    write(home/'.hermes/SOUL.md','You are a private Tiller assistant. Use only this workspace data and granted tools. Never claim access to owner accounts.\n')
    for parent, dirs, files in os.walk(home):
        os.chown(parent,account.pw_uid,account.pw_gid)
        for name in files:os.chown(Path(parent)/name,account.pw_uid,account.pw_gid)
    env={'HOME':str(home),'HERMES_HOME':str(home/'.hermes'),'PYTHONPATH':'/usr/local/lib/hermes-agent',
        'PYTHONDONTWRITEBYTECODE':'1','API_SERVER_KEY':key,'API_SERVER_HOST':'127.0.0.1','API_SERVER_PORT':'8662',
        'NODE_ENV':'production','TILLER_ISOLATED_CHAT':'1','TILLER_WORKSPACE_ID':w['id'],'TILLER_WORKSPACE_NAME':w['id'],'TILLER_SOCKET':'/run/private/tiller.sock',
        'TILLER_TOKEN':signing,'TILLER_ENROLLMENT_TOKEN':pair,'TILLER_STATE_DIR':str(home/'state'),
        'TILLER_HERMES_URL':'http://127.0.0.1:8662','TILLER_HERMES_KEY':key,
        'TILLER_HERMES_MODEL':'tiller-proxy::'+MODEL,'TILLER_TOOL_NARRATION_MODEL':MODEL,'TILLER_DEFAULT_MODEL':'hermes-agent',
        'TILLER_DEFAULT_PROVIDER':'hermes','TILLER_CLAUDE':'0','TILLER_CODEX_BIN':'/usr/bin/false',
        'TILLER_CLAUDE_BIN':'/usr/bin/false','TILLER_PROXY_URL':'http://127.0.0.1:8663',
        'TILLER_PEERS':'[]','TILLER_PUBLIC_URL':'https://'+w['domain'],
        'TILLER_ISOLATED_FULL_MODELS':'1','TILLER_ISOLATED_DEVICES':'0','PATH':'/usr/local/bin:/usr/bin:/bin'}
    if upstream.get('realtimeUrl') and upstream.get('realtimeKey'):
        env.update(TILLER_REALTIME_URL='http://127.0.0.1:8663/v1',TILLER_REALTIME_KEY='namespace-broker',TILLER_REALTIME_MODELS='gpt-realtime,gpt-realtime-mini,gpt-realtime-2.1,gpt-realtime-2.1-mini,gpt-realtime-2,gpt-realtime-1.5,gpt-realtime-2025-08-28,gpt-realtime-mini-2025-12-15')
    # Voice lanes WebRTC cannot carry (Gemini Live, Qwen-Omni, ElevenLabs) reach
    # this namespace the same way models do -- a socket bound into the chroot.
    # Advertise them only when both halves are really there, so a workspace is
    # never offered a lane that could only fail at connect.
    voice_token=Path('/etc/tiller-realtime/auth.token')
    if Path('/run/tiller-voice-bridge/voice.sock').exists() and voice_token.exists():
        env.update(TILLER_VOICE_BRIDGE_SOCKET='/run/voice/voice.sock',
                   TILLER_VOICE_BRIDGE_TOKEN=voice_token.read_text().strip(),
                   TILLER_VOICE_BRIDGE_MODELS='gemini-3.8-live:conversation,qwen3.5-omni-flash-realtime:conversation,qwen3.8-omni-flash-realtime:conversation,elevenlabs-agent:conversation')
    write(w['env'],''.join(k+'='+v+'\n' for k,v in env.items()))
    write(w['brokerConfig'],json.dumps({**upstream,'clientKey':client})+'\n',0o640)
    config_dir=Path(w['env']).parent
    os.chown(config_dir,0,broker_account.pw_gid);config_dir.chmod(0o750)
    os.chown(w['brokerConfig'],0,broker_account.pw_gid)
    jail=Path('/var/lib')/(user+'-root')
    for part in ['app','usr','etc/ssl','dev','proc','sys','tmp','run/private','run/model','var',str(home)[1:]]:
        (jail/part).mkdir(parents=True,exist_ok=True,mode=0o755)
    for parent,dirs,files in os.walk(jail):Path(parent).chmod(0o755)
    for name,target in [('bin','usr/bin'),('lib','usr/lib'),('lib64','usr/lib64')]:
        (jail/name).symlink_to(target)
    for name,content in units(w).items():write(Path('/etc/systemd/system')/name,content,0o644)
    route='\n'+w['domain']+' {\n tls {\n  dns cloudflare {env.CF_API_TOKEN}\n }\n header {\n  Referrer-Policy no-referrer\n  X-Content-Type-Options nosniff\n }\n reverse_proxy unix/'+w['socket']+' {\n  flush_interval -1\n }\n}\n'
    try:
        run('systemctl','daemon-reload')
        # The workspace is registered after health checks; provision its code
        # service explicitly using the same shared unit generator.
        import importlib.util
        code_spec=importlib.util.spec_from_file_location('workspace_code_provision',RELEASE/'scripts/provision-workspace-code.py')
        code_module=importlib.util.module_from_spec(code_spec);code_spec.loader.exec_module(code_module)
        code_module.provision_one(w)
        run('systemctl','daemon-reload')
        run('systemctl','start','tiller-'+w['id']+'-code.service')
        run('systemctl','start',w['service'])
        import importlib.util
        spec=importlib.util.spec_from_file_location('activation',RELEASE/'scripts/activate-shared.py')
        activation=importlib.util.module_from_spec(spec);spec.loader.exec_module(activation)
        activation.wait_healthy([w], RELEASE)
        write(caddy,old_caddy+route,0o644)
        run('systemctl','reload','caddy')
        registry['workspaces'].append(w)
        write(REGISTRY,json.dumps(registry,indent=2)+'\n')
        run('systemctl','enable',w['service'],w['brokerService'],'tiller-'+w['id']+'-code.service')
    except Exception:
        write(caddy,old_caddy,0o644)
        run('systemctl','reload','caddy')
        run('systemctl','stop',w['service'],w['brokerService'],'tiller-'+w['id']+'-code.service')
        raise RuntimeError('Provisioning incomplete; new services stopped. Private files retained for repair; no credentials printed.') from None
    link=Path('/etc')/user/'pairing-link.txt'
    write(link,'https://'+w['domain']+'/?token='+pair+'\n')
    print('Created '+w['id']+'. Pairing link saved root-only at '+str(link)+'. DNS must point to this VPS.')

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('name');parser.add_argument('--domain',required=True)
    parser.add_argument('--provider-config',default='/etc/tiller-gf/model.json')
    parser.add_argument('--apply',action='store_true')
    args=parser.parse_args();w=identity(args.name,args.domain)
    if args.apply:
        import fcntl
        with open('/opt/tiller-releases/deploy.lock','a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            create(w,args.provider_config)
    else:print(json.dumps({'plan':w,'sharedRelease':str(RELEASE),'devices':False,'ownerAccounts':False},indent=2))

if __name__=='__main__':main()
