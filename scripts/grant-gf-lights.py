"""VPS: explicit GF light grant. No actuation or credential output."""
import json,os
from pathlib import Path
p=Path('/etc/tiller-gf/model.json');data=json.loads(p.read_text())
data['allowedDeviceIds']=['bfea4b78990b186bdbxrgi','000000000000000000000f','0000000000000000000011','0000000000000000000019','000000000000000000000c']
st=p.stat();temp=p.with_suffix('.lights.tmp');temp.write_text(json.dumps(data));os.chmod(temp,st.st_mode);os.chown(temp,st.st_uid,st.st_gid);temp.replace(p)
print('GF grant saved: five identified light switches. No physical commands sent.')
