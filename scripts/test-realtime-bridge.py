"""Offline tests for the realtime bridge's tool loop.

The loop is the part that cannot be checked by inspection: the bridge has to
translate a vendor's tool request into OpenAI's `function_call` item, and
translate the client's `function_call_output` back into whatever that vendor
calls a tool result. Three vendors, three different dialects, and a silent
mismatch looks exactly like "the voice model just didn't call the tool".

Run: python3 scripts/test-realtime-bridge.py
"""
import asyncio
import importlib.util
import json
import types
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    'bridge', Path(__file__).resolve().parents[1] / 'docs/ops/realtime-bridge.py')
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)

_STOP = object()


class FakeWs:
    """Stands in for the client socket: records emits, replays queued frames."""

    def __init__(self):
        self.q = asyncio.Queue()
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.q.get()
        if item is _STOP:
            raise StopAsyncIteration
        return item

    def types(self, name):
        return [m for m in self.sent if m.get('type') == name]


class FakeUp:
    """Stands in for the vendor socket."""

    def __init__(self, first):
        self.first = first
        self.q = asyncio.Queue()
        self.sent = []

    async def recv(self):
        return self.first

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.q.get()
        if item is _STOP:
            raise StopAsyncIteration
        return item

    def find(self, key):
        return [m for m in self.sent if key in m]


class ToolLoop(unittest.TestCase):
    # --- pure translation helpers -------------------------------------------
    def test_session_tools_accepts_both_dialects(self):
        flat = {'tools': [{'type': 'function', 'name': 'get_time', 'description': 'd',
                           'parameters': {'type': 'object', 'properties': {'c': {'type': 'string'}}}}]}
        nested = {'tools': [{'type': 'function', 'function': {'name': 'get_time', 'description': 'd',
                                                              'parameters': {'type': 'object'}}}]}
        for sess in (flat, nested):
            decls, chat = b.session_tools(sess)
            self.assertEqual(decls, [{'name': 'get_time', 'description': 'd',
                                      'parameters': {'type': 'object', 'properties': {'c': {'type': 'string'}}}
                                      if sess is flat else {'type': 'object'}}])
            self.assertEqual(chat, [{'type': 'function', 'function': decls[0]}])
        # No tools, junk tools and a schema-less tool must not raise -- a client
        # that omits `parameters` is normal and Gemini rejects a null schema.
        self.assertEqual(b.session_tools({}), ([], []))
        self.assertEqual(b.session_tools({'tools': [None, {'name': ''}]}), ([], []))
        decls, _ = b.session_tools({'tools': [{'name': 'ping'}]})
        self.assertEqual(decls, [{'name': 'ping', 'description': '',
                                  'parameters': {'type': 'object', 'properties': {}}}])

    def test_gemini_schemas_lose_the_keywords_it_rejects(self):
        # Gemini answers 1007 to additionalProperties and drops the session,
        # which is how the workspace tool's own schema lost the whole lane.
        decls, chat = b.session_tools({'tools': [{'name': 'workspace_assistant', 'parameters': {
            'type': 'object', 'properties': {'text': {'type': 'string'}},
            'required': ['text'], 'additionalProperties': False}}]})
        assert 'additionalProperties' not in decls[0]['parameters']
        # The vendor that DOES accept it keeps the schema the client sent.
        assert chat[0]['function']['parameters']['additionalProperties'] is False
        # Nesting and a schema stripped of its type both survive.
        nested = b.session_tools({'tools': [{'name': 'x', 'parameters': {'type': 'object',
            'properties': {'a': {'type': 'object', 'properties': {'b': {'type': 'string'}},
                                 'additionalProperties': False}}}}]})[0][0]['parameters']
        assert nested['properties']['a'] == {'type': 'object', 'properties': {'b': {'type': 'string'}}}
        assert b.gemini_schema({'properties': {}}) == {'type': 'object', 'properties': {}}

    def test_a_client_that_never_sends_session_update_is_still_served(self):
        # Most clients open with session.update, but a client may open with
        # audio or with nothing at all. Reading the tools only on that branch
        # made a missing first frame an UnboundLocalError that killed the lane
        # -- the bridge opened and closed the connection with no diagnosis.
        for opening in ({'type': 'input_audio_buffer.append', 'audio': 'AAA='}, {'type': None}, None):
            instructions, translate_to, gemini_tools, chat_tools = b.session_request(opening)
            self.assertEqual((instructions, translate_to, gemini_tools, chat_tools), ('', '', [], []))
        # And the session.update shape still carries everything through.
        tools = [{'type': 'function', 'name': 'get_time', 'parameters': {'type': 'object'}}]
        instructions, translate_to, gemini_tools, chat_tools = b.session_request({'type': 'session.update',
            'session': {'instructions': 'be brief', 'translate_to': 'ru', 'tools': tools}})
        self.assertEqual(instructions, 'be brief')
        self.assertEqual(translate_to, 'ru')
        self.assertEqual([d['name'] for d in gemini_tools], ['get_time'])
        self.assertEqual(chat_tools[0]['function']['name'], 'get_time')

    def test_tool_response_normalises_to_an_object(self):
        self.assertEqual(b._tool_response('{"time":"13:37"}'), {'time': '13:37'})
        self.assertEqual(b._tool_response('plain text'), {'result': 'plain text'})
        self.assertEqual(b._tool_response([1, 2]), {'result': [1, 2]})
        self.assertEqual(b._tool_response({'a': 1}), {'a': 1})

    # --- per-vendor round trips ---------------------------------------------
    def test_gemini_declares_tools_and_closes_the_loop(self):
        up = FakeUp(json.dumps({'setupComplete': {}}))
        ws = FakeWs()
        b.websockets = types.SimpleNamespace(connect=lambda *a, **k: up)
        tools = [{'name': 'get_time', 'description': 'd', 'parameters': {'type': 'object'}}]

        async def drive():
            task = asyncio.create_task(b.run_gemini(
                b.Client(ws), 'models/gemini-3.8-live', 'sys', 'KEY', None, '', tools))
            await asyncio.sleep(0.05)
            # declared once, at setup -- Gemini has no mid-session tool update
            self.assertEqual(up.sent[0]['setup']['tools'], [{'functionDeclarations': tools}])
            await up.q.put(json.dumps({'toolCall': {'functionCalls': [
                {'id': 'c1', 'name': 'get_time', 'args': {'city': 'Nahariya'}}]}}))
            await asyncio.sleep(0.05)
            args = ws.types('response.function_call_arguments.done')[0]
            self.assertEqual((args['call_id'], args['name']), ('c1', 'get_time'))
            self.assertEqual(json.loads(args['arguments']), {'city': 'Nahariya'})
            item = ws.types('response.output_item.done')[0]['item']
            self.assertEqual((item['type'], item['call_id'], item['name']),
                             ('function_call', 'c1', 'get_time'))
            # No `name`: no real client sends one (neither the web client nor the
            # Kotlin driver), and Gemini rejects a functionResponse without it --
            # so the bridge has to remember what the vendor declared.
            await ws.q.put(json.dumps({'type': 'conversation.item.create', 'item': {
                'type': 'function_call_output', 'call_id': 'c1',
                'output': '{"time":"13:37"}'}}))
            await asyncio.sleep(0.05)
            await ws.q.put(_STOP)
            await up.q.put(_STOP)
            await asyncio.wait_for(task, 2)
        asyncio.run(drive())
        resp = up.find('toolResponse')[0]['toolResponse']['functionResponses'][0]
        self.assertEqual(resp, {'id': 'c1', 'name': 'get_time', 'response': {'time': '13:37'}})

    def test_gemini_captions_keep_one_item_id_per_utterance(self):
        # The fragments must be accumulated under a stable id: Gemini supplies no
        # item ids of its own, and both clients drop a caption event that has
        # none. This is the path a tool-call-only test never walks -- it stayed
        # green while every Gemini call died on the user's first spoken word.
        up = FakeUp(json.dumps({'setupComplete': {}}))
        ws = FakeWs()
        b.websockets = types.SimpleNamespace(connect=lambda *a, **k: up)

        async def drive():
            task = asyncio.create_task(b.run_gemini(
                b.Client(ws), 'models/gemini-3.8-live', 'sys', 'KEY'))
            await asyncio.sleep(0.05)

            def content(**kw):
                return up.q.put(json.dumps({'serverContent': kw}))

            await content(inputTranscription={'text': 'turn on'})
            await content(outputTranscription={'text': 'Sure'})
            await content(outputTranscription={'text': ', done.'})
            await asyncio.sleep(0.05)
            await content(turnComplete=True)
            # A second utterance must open fresh ids rather than append over the
            # first one's caption.
            await content(inputTranscription={'text': 'and off'})
            await asyncio.sleep(0.05)
            # An interrupted answer closes its caption where it stopped.
            await content(outputTranscription={'text': 'Wait'})
            await content(interrupted=True)
            await asyncio.sleep(0.05)
            await ws.q.put(_STOP)
            await up.q.put(_STOP)
            await asyncio.wait_for(task, 2)
        asyncio.run(drive())

        heard = ws.types('conversation.item.input_audio_transcription.delta')
        heard_done = ws.types('conversation.item.input_audio_transcription.done')
        said = ws.types('response.output_audio_transcript.delta')
        said_done = ws.types('response.output_audio_transcript.done')
        # Never a fragment without an id, and never one id smeared over two turns.
        every = heard + heard_done + said + said_done
        self.assertTrue(all(isinstance(e['item_id'], str) and e['item_id'] for e in every))
        self.assertEqual([e['item_id'] for e in heard], ['in-1', 'in-3'])
        self.assertEqual([e['item_id'] for e in said], ['out-2', 'out-2', 'out-4'])
        self.assertEqual(heard_done[0], {'type': 'conversation.item.input_audio_transcription.done',
                                         'item_id': 'in-1', 'transcript': 'turn on'})
        # The whole answer lands on the id its fragments opened.
        self.assertEqual((said_done[-2]['item_id'], said_done[-2]['transcript']),
                         ('out-2', 'Sure, done.'))
        # The interrupted answer is filed as final at the point it was cut off.
        self.assertEqual(said_done[-1], {'type': 'response.output_audio_transcript.done',
                                         'item_id': 'out-4', 'transcript': 'Wait'})
        # Barge-in is reported as speech_started: that is the event both clients
        # clear their queued playout on, so speech_stopped would leave the
        # cut-off answer playing over the user.
        self.assertEqual(len(ws.types('input_audio_buffer.speech_started')), 1)
        self.assertEqual(ws.types('input_audio_buffer.speech_stopped'), [])

    def test_dashscope_declares_tools_and_closes_the_loop(self):
        up = FakeUp(json.dumps({'type': 'session.created'}))
        ws = FakeWs()
        b.websockets = types.SimpleNamespace(connect=lambda *a, **k: up)
        tools = [{'type': 'function', 'function': {'name': 'get_time', 'parameters': {'type': 'object'}}}]

        async def drive():
            task = asyncio.create_task(b.run_dashscope(
                b.Client(ws), 'qwen3.5-omni-plus-realtime', 'sys', 'KEY', 'Tina', '', tools))
            await asyncio.sleep(0.05)
            update = [m for m in up.sent if m.get('type') == 'session.update'][0]
            self.assertEqual(update['session']['tools'], tools)
            await up.q.put(json.dumps({'type': 'response.function_call_arguments.done',
                                       'call_id': 'c9', 'name': 'get_time',
                                       'arguments': '{"city":"Nahariya"}'}))
            await asyncio.sleep(0.05)
            args = ws.types('response.function_call_arguments.done')[0]
            self.assertEqual(args['call_id'], 'c9')
            self.assertEqual(ws.types('response.output_item.done')[0]['item']['type'], 'function_call')
            await ws.q.put(json.dumps({'type': 'conversation.item.create', 'item': {
                'type': 'function_call_output', 'call_id': 'c9',
                'output': json.dumps({'time': '13:37'})}}))
            await asyncio.sleep(0.05)
            await ws.q.put(_STOP)
            await up.q.put(_STOP)
            await asyncio.wait_for(task, 2)
        asyncio.run(drive())
        echo = [m for m in up.sent if m.get('type') == 'conversation.item.create'
                and m['item'].get('type') == 'function_call_output'][0]
        self.assertEqual(echo['item']['call_id'], 'c9')
        self.assertEqual(json.loads(echo['item']['output']), {'time': '13:37'})

    def test_elevenlabs_maps_client_tools(self):
        up = FakeUp(json.dumps({'type': 'conversation_initiation_metadata'}))
        ws = FakeWs()
        b.websockets = types.SimpleNamespace(connect=lambda *a, **k: up)

        async def drive():
            task = asyncio.create_task(b.run_elevenlabs(
                b.Client(ws), 'elevenlabs-agent', 'sys', 'KEY'))
            await asyncio.sleep(0.05)
            # Their agent declares client tools itself; the bridge only relays.
            await up.q.put(json.dumps({'type': 'client_tool_call', 'client_tool_call': {
                'tool_name': 'get_time', 'tool_call_id': 't1', 'parameters': {'city': 'Nahariya'}}}))
            await asyncio.sleep(0.05)
            args = ws.types('response.function_call_arguments.done')[0]
            self.assertEqual((args['call_id'], args['name']), ('t1', 'get_time'))
            await ws.q.put(json.dumps({'type': 'conversation.item.create', 'item': {
                'type': 'function_call_output', 'call_id': 't1',
                'output': json.dumps({'time': '13:37'})}}))
            await asyncio.sleep(0.05)
            await ws.q.put(_STOP)
            await up.q.put(_STOP)
            await asyncio.wait_for(task, 2)
        asyncio.run(drive())
        result = [m for m in up.sent if m.get('type') == 'client_tool_result'][0]
        self.assertEqual(result['tool_call_id'], 't1')
        self.assertEqual(json.loads(result['result']), {'time': '13:37'})
        self.assertFalse(result['is_error'])

    def test_text_turn_is_still_refused_where_unsupported(self):
        """ElevenLabs text turns stay an explicit error, not a silent no-op."""
        up = FakeUp(json.dumps({'type': 'conversation_initiation_metadata'}))
        ws = FakeWs()
        b.websockets = types.SimpleNamespace(connect=lambda *a, **k: up)

        async def drive():
            task = asyncio.create_task(b.run_elevenlabs(
                b.Client(ws), 'elevenlabs-agent', 'sys', 'KEY'))
            await asyncio.sleep(0.05)
            await ws.q.put(json.dumps({'type': 'conversation.item.create', 'item': {
                'type': 'message', 'content': [{'type': 'input_text', 'text': 'hi'}]}}))
            await asyncio.sleep(0.05)
            await ws.q.put(_STOP)
            await up.q.put(_STOP)
            await asyncio.wait_for(task, 2)
        asyncio.run(drive())
        self.assertEqual(ws.types('error')[0]['error']['type'], 'unsupported')


if __name__ == '__main__':
    unittest.main(verbosity=2)
