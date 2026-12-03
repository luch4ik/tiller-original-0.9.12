"""Loopback-only WebRTC signaling companion in front of ai-proxy.

Sanitizes the client's session and forwards the SDP exchange to ai-proxy, which
owns provider selection, key rotation and cooldown. This process holds no
provider credential and never talks to the provider directly -- it used to read
a single key from the proxy's admin API and pin it forever, which meant one
unentitled key broke gpt-realtime-2.1 for every caller while 53 other OpenAI
keys went unused. The browser receives only SDP, never a credential.
"""
import asyncio
import hmac
import json
import os
from pathlib import Path

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
# Every entry below passed a real browser WebRTC audio canary (audio bytes +
# completed response) through this companion on 2026-09-23. Order matters:
# modelDetails[0..1] are asserted by tests and drive the picker default.
# NOT listed: gpt-realtime-whisper (transcription-only) and
# gpt-realtime-translate (fails the canary -- translation-mode session).
MODELS = ('gpt-realtime', 'gpt-realtime-mini', 'gpt-realtime-2.1',
          'gpt-realtime-2.1-mini', 'gpt-realtime-2', 'gpt-realtime-1.5',
          'gpt-realtime-2025-08-28', 'gpt-realtime-mini-2025-12-15')
# ai-proxy's realtime signalling route. Loopback, so no credential is sent.
PROXY_URL = os.environ.get('REALTIME_PROXY_URL', 'http://127.0.0.1:9090/v1/realtime/calls')
# Test hook only: swap in an httpx.MockTransport. None keeps the real transport.
TRANSPORT = None
pending = 0

def permitted(request):
    token = Path(os.environ['REALTIME_AUTH_FILE']).read_text().strip()
    return bool(token) and hmac.compare_digest(request.headers.get('authorization',''), 'Bearer '+token)

@app.middleware('http')
async def guard(request: Request, call_next):
    if not permitted(request):return JSONResponse({'error':'Unauthorized'},status_code=401)
    response = await call_next(request)
    response.headers['Cache-Control']='no-store'
    return response

@app.get('/v1/realtime/models')
async def models():
    return {'models':list(MODELS),'transport':'webrtc'}

def validate(sdp, session):
    if not isinstance(sdp,str) or not sdp.startswith('v=0') or len(sdp)>64000:
        raise ValueError('Invalid SDP')
    if not isinstance(session,dict) or session.get('model') not in MODELS:
        raise ValueError('Unsupported realtime model')
    instructions=session.get('instructions','')
    # Tiller seeds the voice model with recent workspace conversation; bounded, never a URL or a key.
    if not isinstance(instructions,str) or len(instructions)>16000:
        raise ValueError('Invalid instructions')
    # Never accept a client-supplied URL, tools, model fallback or secrets.
    result = {'type':'realtime','model':session['model'],'instructions':instructions,
        'audio':{'input':{'turn_detection':{'type':'server_vad','create_response':True,'interrupt_response':True}},'output':{'voice':'marin'}}}
    # Captions are opt-in, with a fixed transcription model and bounded language.
    audio = session.get('audio')
    input_audio = audio.get('input') if isinstance(audio, dict) else None
    transcription = input_audio.get('transcription') if isinstance(input_audio, dict) else None
    if isinstance(transcription, dict):
        language = transcription.get('language')
        if language is not None and (not isinstance(language, str) or len(language) != 2 or not language.isascii() or not language.islower() or not language.isalpha()):
            raise ValueError('Invalid transcription language')
        result['audio']['input']['transcription'] = {'model': 'gpt-4o-mini-transcribe'}
        if language:
            result['audio']['input']['transcription']['language'] = language
    # Only the fixed workspace delegate is allowed, never arbitrary tools.
    tools=session.get('tools')
    delegate=next((t for t in tools if isinstance(t,dict) and t.get('name')=='workspace_assistant'),None) if isinstance(tools,list) else None
    if delegate is not None:
        description=delegate.get('description')
        if not isinstance(description,str) or not (0<len(description)<=600):
            description='Ask the workspace assistant. It owns memory, history, and tools.'
        result['tools']=[{'type':'function','name':'workspace_assistant','description':description,
            'parameters':{'type':'object','properties':{'text':{'type':'string'}},'required':['text'],'additionalProperties':False}}]
        # auto: the voice model may answer conversational turns itself; required: every turn is delegated.
        choice=session.get('tool_choice','auto')
        if choice not in ('auto','required'):
            raise ValueError('Invalid tool choice')
        result['tool_choice']=choice
    return result

@app.post('/v1/realtime/calls')
async def call(request: Request):
    global pending
    if pending>=4:return JSONResponse({'error':'Voice signaling busy'},status_code=429)
    pending+=1
    try:
        raw=bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw)>80000:return JSONResponse({'error':'Request too large'},status_code=413)
        # Parse bounded multipart without letting Starlette spool arbitrary files.
        from email.parser import BytesParser
        from email.policy import default
        separator=bytes([13,10])
        mime=BytesParser(policy=default).parsebytes(('Content-Type: '+request.headers.get('content-type','')).encode()+separator+b'MIME-Version: 1.0'+separator+separator+raw)
        fields={}
        if not mime.is_multipart():raise ValueError('Multipart required')
        for part in mime.iter_parts():
            name=part.get_param('name',header='content-disposition')
            if name not in ('sdp','session') or name in fields or part.get_filename():raise ValueError('Invalid fields')
            fields[name]=part.get_payload(decode=True).decode()
        sdp=fields['sdp'];session=validate(sdp,json.loads(fields['session']))
        # ai-proxy picks and rotates the provider key; this process never sees one.
        async with httpx.AsyncClient(timeout=25,follow_redirects=False,transport=TRANSPORT) as upstream:
            response=await upstream.post(PROXY_URL,
                files={'sdp':(None,sdp),'session':(None,json.dumps(session))},
                headers={'X-Tiller-Realtime':'companion'})
        if response.status_code not in (200,201):
            # Preserve ai-proxy's upstream status so the helm keeps naming the
            # real provider failure; fall back to our own status, always 400-599.
            try: detail=response.json()
            except Exception: detail={}
            upstream_status=detail.get('upstreamStatus') if isinstance(detail,dict) else None
            if not (isinstance(upstream_status,int) and 400<=upstream_status<=599):
                upstream_status=response.status_code
            return JSONResponse({'error':'Realtime provider rejected call','upstreamStatus':upstream_status},status_code=502)
        if not response.text.startswith('v=0') or len(response.content)>64000:
            return JSONResponse({'error':'Invalid provider answer'},status_code=502)
        return Response(response.content,media_type='application/sdp',status_code=201)
    except (ValueError,KeyError,UnicodeError):return JSONResponse({'error':'Invalid voice request'},status_code=400)
    except Exception:return JSONResponse({'error':'Realtime signaling unavailable'},status_code=502)
    finally:pending-=1

if __name__=='__main__':
    import uvicorn
    uvicorn.run(app,host='127.0.0.1',port=int(os.environ.get('REALTIME_PORT','9094')),access_log=False,log_level='warning')
