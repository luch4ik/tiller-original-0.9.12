import asyncio
import json
from unittest.mock import MagicMock
from aiohttp import web
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
from hermes_state import SessionDB

def test_durable_delivery_and_replay(tmp_path):
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('tiller-qa', source='api_server')
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    async def database(): return db
    adapter._ensure_session_db_async = database
    adapter._check_auth = lambda r: None
    try:
        result = asyncio.run(adapter.send('tiller-qa', 'QA result'))
        assert result.success
        assert db.get_messages('tiller-qa')[-1]['content'] == '[Scheduled update]\nQA result'
        request = MagicMock(query={'after': '0'})
        rows = json.loads(asyncio.run(adapter._handle_deliveries(request)).text)['data']
        assert len(rows) == 1 and rows[0]['session_id'] == 'tiller-qa'
        request.query = {'after': str(rows[0]['id'])}
        assert json.loads(asyncio.run(adapter._handle_deliveries(request)).text)['data'] == []
        assert not asyncio.run(adapter.send('missing', 'QA result')).success
        assert not asyncio.run(adapter.send('../tiller-qa', 'QA result')).success
        assert not asyncio.run(adapter.send('tiller-qa', ' ')).success
        request.query = {'after': '-1'}
        assert asyncio.run(adapter._handle_deliveries(request)).status == 400
        adapter._check_auth = lambda r: web.json_response({}, status=401)
        assert asyncio.run(adapter._handle_deliveries(request)).status == 401
    finally:
        db.close()
