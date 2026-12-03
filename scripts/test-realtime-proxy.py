import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
import httpx
from fastapi.testclient import TestClient

spec=importlib.util.spec_from_file_location('realtime',Path(__file__).resolve().parents[1]/'docs/ops/realtime-proxy.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class Tests(unittest.TestCase):
    def test_validation(self):
        self.assertEqual(m.validate('v=0', {'model':'gpt-realtime-mini'})['model'], 'gpt-realtime-mini')
        # The cap is 16000, not 4000: this row asserted 4001 and had been failing
        # against the shipped companion since the bound was raised.
        for sdp, session in [('bad',{'model':'gpt-realtime'}),('v=0',{'model':'other'}),('v=0',{'model':'gpt-realtime','instructions':'x'*16001})]:
            with self.assertRaises(ValueError):m.validate(sdp,session)
        result=m.validate('v=0',{'model':'gpt-realtime','tools':[{'secret':'no'}],'audio':{'output':{'voice':'evil'}}})
        self.assertNotIn('tools',result)
        self.assertEqual(result['audio']['output']['voice'],'marin')
        # tool_choice defaults to 'auto' (the voice model may answer conversational
        # turns itself) and only 'required' forces every turn through the delegate.
        result=m.validate('v=0',{'model':'gpt-realtime','tools':[{'name':'workspace_assistant'},{'name':'shell'}]})
        self.assertEqual(result['tool_choice'],'auto')
        self.assertEqual([t['name'] for t in result['tools']],['workspace_assistant'])
        result=m.validate('v=0',{'model':'gpt-realtime','tools':[{'name':'workspace_assistant'}],'tool_choice':'required'})
        self.assertEqual(result['tool_choice'],'required')
        with self.assertRaises(ValueError):m.validate('v=0',{'model':'gpt-realtime','tools':[{'name':'workspace_assistant'}],'tool_choice':'always'})
    def test_http_boundaries(self):
        with tempfile.TemporaryDirectory() as folder:
            p=Path(folder)/'token';p.touch();p.chmod(0o600)
            # Test fixture, not a credential.
            p.write_text('fixture')
            os.environ['REALTIME_AUTH_FILE']=str(p)
            client=TestClient(m.app)
            self.assertEqual(client.get('/v1/realtime/models').status_code,401)
            headers={'Authorization':'Bearer fixture'}
            self.assertEqual(client.get('/v1/realtime/models',headers=headers).json()['transport'],'webrtc')
            self.assertEqual(client.post('/v1/realtime/calls',headers=headers,content=b'x'*80001).status_code,413)
            self.assertEqual(client.post('/v1/realtime/calls',headers=headers,files={'sdp':(None,'v=0'),'session':(None,json.dumps({'model':'wrong'}))}).status_code,400)
            self.assertEqual(m.pending,0)
    def test_captions_are_fixed_model_and_language_only(self):
        session={'model':'gpt-realtime','audio':{'input':{'transcription':{'model':'arbitrary','language':'he','prompt':'not forwarded'}}}}
        self.assertEqual(m.validate('v=0',session)['audio']['input']['transcription'],{'model':'gpt-4o-mini-transcribe','language':'he'})
        session['audio']['input']['transcription']={}
        self.assertEqual(m.validate('v=0',session)['audio']['input']['transcription'],{'model':'gpt-4o-mini-transcribe'})
        for language in ['auto','HE','en-US','x'*9000,12,'אב']:
            session['audio']['input']['transcription']={'language':language}
            with self.assertRaises(ValueError):m.validate('v=0',session)

    def _client_with_upstream(self, handler, folder):
        """TestClient for the companion with ai-proxy's hop replaced by a mock."""
        self.addCleanup(setattr, m, 'TRANSPORT', None)
        m.TRANSPORT = httpx.MockTransport(handler)
        p=Path(folder)/'token';p.touch();p.chmod(0o600);p.write_text('fixture')
        os.environ['REALTIME_AUTH_FILE']=str(p)
        return TestClient(m.app), {'Authorization':'Bearer fixture'}

    def test_forwards_to_ai_proxy_without_any_credential(self):
        seen={}
        def handler(request):
            seen['url']=str(request.url)
            seen['auth']=request.headers.get('authorization')
            body=request.content
            seen['has_sdp']=b'name="sdp"' in body
            seen['has_session']=b'name="session"' in body
            return httpx.Response(201, content=b'v=0\r\ns=-\r\nanswer')
        with tempfile.TemporaryDirectory() as folder:
            client, headers = self._client_with_upstream(handler, folder)
            r=client.post('/v1/realtime/calls',headers=headers,
                files={'sdp':(None,'v=0'),'session':(None,json.dumps({'model':'gpt-realtime','tools':[{'secret':'no'}]}))})
        self.assertEqual(r.status_code,201)
        self.assertTrue(r.text.startswith('v=0'))
        self.assertEqual(seen['url'],'http://127.0.0.1:9090/v1/realtime/calls')
        # The whole point: the companion holds no provider credential any more.
        self.assertIsNone(seen['auth'])
        self.assertTrue(seen['has_sdp'] and seen['has_session'])
        self.assertNotIn('secret', str(seen))

    def test_upstream_status_is_preserved_for_the_helm(self):
        def handler(request):
            return httpx.Response(502, json={'error':'Realtime provider rejected call','upstreamStatus':403})
        with tempfile.TemporaryDirectory() as folder:
            client, headers = self._client_with_upstream(handler, folder)
            r=client.post('/v1/realtime/calls',headers=headers,
                files={'sdp':(None,'v=0'),'session':(None,json.dumps({'model':'gpt-realtime-2.1'}))})
        self.assertEqual(r.status_code,502)
        self.assertEqual(r.json()['upstreamStatus'],403)

    def test_upstream_status_falls_back_to_a_valid_integer(self):
        # ai-proxy may answer 429/503 without an upstreamStatus (e.g. its own
        # concurrency guard). The helm needs a 400-599 integer every time.
        for upstream in [httpx.Response(503, json={'error':'No realtime key available'}),
                         httpx.Response(429, json={'error':'Voice signaling busy'}),
                         httpx.Response(500, text='not json')]:
            def handler(request, _u=upstream): return _u
            with tempfile.TemporaryDirectory() as folder:
                client, headers = self._client_with_upstream(handler, folder)
                r=client.post('/v1/realtime/calls',headers=headers,
                    files={'sdp':(None,'v=0'),'session':(None,json.dumps({'model':'gpt-realtime'}))})
            self.assertEqual(r.status_code,502)
            self.assertIsInstance(r.json()['upstreamStatus'],int)
            self.assertTrue(400<=r.json()['upstreamStatus']<=599)

    def test_invalid_upstream_answer_is_refused(self):
        def handler(request):
            return httpx.Response(201, content=b'not-an-sdp')
        with tempfile.TemporaryDirectory() as folder:
            client, headers = self._client_with_upstream(handler, folder)
            r=client.post('/v1/realtime/calls',headers=headers,
                files={'sdp':(None,'v=0'),'session':(None,json.dumps({'model':'gpt-realtime'}))})
        self.assertEqual(r.status_code,502)
        self.assertEqual(m.pending,0)

if __name__=='__main__':unittest.main()
