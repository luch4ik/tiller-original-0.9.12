"""Bounded text-to-live-audio canary using existing serving credentials only.

No key is returned to the laptop. No pool scan, signup, rotation, or proxy reload.
This is not microphone or Tiller workspace integration evidence.
"""
import shlex
import subprocess
import os

remote = r'''
import asyncio,json,pathlib,httpx
async def main():
 import websockets
 admin=pathlib.Path('/root/.config/keyfarm/admin.token').read_text().strip()
 with httpx.Client(timeout=10,follow_redirects=False) as c:
  response=c.get('http://127.0.0.1:9090/admin/key/gemini',headers={'X-Admin-Token':admin})
  if response.status_code!=200:
   print(json.dumps({'model':'gemini-3.1-flash-live-preview','stage':'existing-serving-credential','status':response.status_code}));return
  key=response.json()['key']
 model='gemini-3.1-flash-live-preview'
 result={'model':model,'setup':False,'audioBytes':0,'turnComplete':False}
 try:
  async with asyncio.timeout(35):
   async with websockets.connect('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',additional_headers={'x-goog-api-key':key},open_timeout=12,max_size=2000000) as ws:
    await ws.send(json.dumps({'setup':{'model':'models/'+model,'generationConfig':{'responseModalities':['AUDIO']}}}))
    import base64
    async for raw in ws:
     event=json.loads(raw)
     if 'setupComplete' in event:
      result['setup']=True
      await ws.send(json.dumps({'clientContent':{'turns':[{'role':'user','parts':[{'text':'Say only: realtime audio test successful.'}]}],'turnComplete':True}}))
     content=event.get('serverContent',{})
     for part in content.get('modelTurn',{}).get('parts',[]):
      audio=part.get('inlineData',{})
      if audio.get('mimeType','').startswith('audio/'):
       result['audioBytes']+=len(base64.b64decode(audio.get('data','')))
     if content.get('turnComplete'):
      result['turnComplete']=True;break
 except Exception as e:
  result['errorType']=type(e).__name__
  response=getattr(e,'response',None)
  if response is not None:result['httpStatus']=getattr(response,'status_code',None)
  close=getattr(e,'rcvd',None)
  if close is not None:
   result['closeCode']=close.code
   reason=close.reason.lower()
   result['reasonClass']=next((label for phrase,label in [('not found','model_not_found'),('not supported','model_or_method_unsupported'),('api key','credential_rejected'),('quota','quota'),('invalid','invalid_request')] if phrase in reason),'unclassified')
 print(json.dumps(result))
asyncio.run(main())
'''
python=os.environ.get('TILLER_QA_REMOTE_PYTHON','python3')
result=subprocess.run(['ssh','-o','ConnectTimeout=8','omc-luchik',shlex.quote(python)+' -c '+shlex.quote(remote)],capture_output=True,text=True,timeout=65)
if result.returncode:raise SystemExit('Remote runtime unavailable; diagnostics suppressed.')
print(result.stdout.strip())
