"""Install existing authorized signaling token without printing it."""
from pathlib import Path
import subprocess
import shutil
path=Path('/home/example/.config/tiller/env')
token=subprocess.check_output(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','cat /etc/tiller-realtime/auth.token'],text=True,stderr=subprocess.PIPE,timeout=15).strip()
assert token and token.isascii() and len(token)<200
values={'TILLER_REALTIME_URL':'http://127.0.0.1:9094/v1','TILLER_REALTIME_KEY':token,'TILLER_REALTIME_MODELS':'gpt-realtime,gpt-realtime-mini,gpt-realtime-2.1'}
old=path.read_text()
new='\n'.join([line for line in old.splitlines() if line.split('=',1)[0] not in values]+[k+'='+v for k,v in values.items()])+'\n'
patch='*** Begin Patch\n*** Update File: '+str(path)+'\n@@\n'+''.join('-'+line+'\n' for line in old.splitlines())+''.join('+'+line+'\n' for line in new.splitlines())+'*** End Patch\n'
result=subprocess.run([shutil.which('apply_patch')],input=patch,text=True,capture_output=True)
assert result.returncode==0,'Local configuration patch failed; output suppressed'
print('Local realtime configuration saved; credentials suppressed.')
