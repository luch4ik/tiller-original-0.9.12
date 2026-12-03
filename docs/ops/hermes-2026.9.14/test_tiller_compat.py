import asyncio
from types import SimpleNamespace
from unittest.mock import MagicMock
import pytest
from aiohttp.test_utils import TestClient, TestServer
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
from gateway.platforms.tiller_compat import _RunEventStream, bind_clarify
from tools import clarify_gateway


@pytest.mark.asyncio
async def test_delivery_and_history_use_real_database():
    adapter = APIServerAdapter(PlatformConfig(enabled=True))
    db = await adapter._ensure_session_db_async()
    db.create_session('delivery-test', source='api_server')
    assert (await adapter.send('delivery-test', 'completed marker')).success
    history = await adapter._conversation_history_for_session('delivery-test')
    assert any('completed marker' in str(row) for row in history)
    assert not (await adapter.send('missing', 'not delivered')).success
    db.close()


@pytest.mark.asyncio
async def test_replay_and_clarify_stop_are_scoped():
    stream = _RunEventStream('run_test')
    stream.put_nowait({'event':'tool.completed','result':'done'})
    stream.put_nowait(None)
    left, right = stream.subscribe(0), stream.subscribe(0)
    assert await left.get() == await right.get()
    assert await left.get() is None
    assert await right.get() is None
    adapter = APIServerAdapter(PlatformConfig(enabled=True))
    events = asyncio.Queue()
    run = SimpleNamespace(run_id='run_test', approval_session_key='run_test', put_event=events.put_nowait)
    agent = SimpleNamespace()
    bind_clarify(adapter, run, agent, asyncio.get_running_loop())
    pending = asyncio.create_task(asyncio.to_thread(agent.clarify_callback, 'which?', ['a','b']))
    event = await asyncio.wait_for(events.get(), 5)
    assert not clarify_gateway.resolve_gateway_clarify(event['clarify_id'], 'a', session_key='other')
    adapter._stopping_run_ids.add('run_test')
    clarify_gateway.clear_session('run_test')
    await asyncio.wait_for(pending, 5)
