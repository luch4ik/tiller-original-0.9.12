"""Add code-only OS identities/jails for registered private workspaces. Root on VPS."""
import importlib.util
import json
import os
from pathlib import Path
import pwd
import subprocess

def unit(w):
    name='tiller-'+w['id']+'-code'
    return f'''[Unit]
Description=Tiller isolated workspace code {w['id']}
[Service]
User={name}
Group=tiller-{w['id']}-model
RootDirectory=/var/lib/{name}-root
ExecStart=/usr/bin/python3 /code/workspace-code.py
BindReadOnlyPaths=/usr /etc/ld.so.cache /opt/tiller-releases/current/docs/ops/workspace-code.py:/code/workspace-code.py /opt/tiller-releases/current/docs/ops/workspace-jobs.py:/code/workspace-jobs.py
BindPaths=/var/lib/{name}-data:/workspace /var/lib/{name}-state:/state /run/{name}:/run/code
RuntimeDirectory={name}
RuntimeDirectoryMode=0750
PrivateNetwork=yes
PrivateDevices=yes
PrivateTmp=yes
ProtectProc=invisible
ProcSubset=pid
MountAPIVFS=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictNamespaces=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
MemoryMax=256M
TasksMax=32
CPUQuota=50%
LimitFSIZE=33554432
UMask=0077
Restart=on-failure
[Install]
WantedBy=multi-user.target
'''

def provision(release, single=None, configure_units=True):
    assert os.geteuid()==0
    spec=importlib.util.spec_from_file_location('activation',release/'scripts/activate-shared.py')
    a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
    registry=Path('/etc/tiller/workspaces.json')
    rows=[single] if single else json.loads((registry if registry.exists() else release/'docs/ops/workspaces.json').read_text())['workspaces']
    for w in rows:
        if not w.get('socket'):continue
        assert w['id'].isalnum()
        name='tiller-'+w['id']+'-code'
        try:account=pwd.getpwnam(name)
        except KeyError:
            subprocess.run(['useradd','--system','--no-create-home','--shell','/usr/sbin/nologin',name],check=True)
            account=pwd.getpwnam(name)
        data=Path('/var/lib')/(name+'-data');data.mkdir(exist_ok=True,mode=0o700);os.chown(data,account.pw_uid,account.pw_gid)
        state=Path('/var/lib')/(name+'-state');state.mkdir(exist_ok=True,mode=0o700);os.chown(state,account.pw_uid,account.pw_gid)
        jail=Path('/var/lib')/(name+'-root')
        for p in ['usr','etc','proc','dev','tmp','code','workspace','state','run/code']:(jail/p).mkdir(parents=True,exist_ok=True)
        # workspace-create runs under umask 077; the jail user must traverse these mount points.
        for parent,dirs,files in os.walk(jail):
            if Path(parent)!=jail/'root':Path(parent).chmod(0o755)
        for p,target in [('bin','usr/bin'),('lib','usr/lib'),('lib64','usr/lib64')]:
            if not (jail/p).is_symlink() and not (jail/p).exists():(jail/p).symlink_to(target)
        if configure_units:
            a.patch(Path('/etc/systemd/system')/(name+'.service'),unit(w))
            subprocess.run(['systemctl','enable',name+'.service'],check=True)
    if configure_units:subprocess.run(['systemctl','daemon-reload'],check=True)

def provision_one(w):provision(Path('/opt/tiller-releases/current'),w)

if __name__=='__main__':
    import sys
    provision(Path(sys.argv[1]).resolve())
