import asyncio
import threading
from unittest.mock import MagicMock

import pytest
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
from tools import clarify_gateway as clarify


def test_clarify_response_requires_matching_session():
    clarify.register('qa-ownership', 'qa-first', 'QA?', None)
    try:
        assert not clarify.resolve_gateway_clarify('qa-ownership', 'wrong', session_key='qa-other')
        assert clarify.has_pending('qa-first')
        assert clarify.resolve_gateway_clarify('qa-ownership', 'right', session_key='qa-first')
        assert clarify.wait_for_response('qa-ownership', 1) == 'right'
    finally:
        clarify.clear_session('qa-first')


def test_stop_unblocks_only_its_clarify():
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    adapter._active_run_agents['qa-run'] = MagicMock()
    adapter._run_approval_sessions['qa-run'] = 'qa-stop'
    clarify.register('qa-stopped', 'qa-stop', 'QA?', None)
    clarify.register('qa-preserved', 'qa-other', 'QA?', None)
    done = threading.Event()
    result = []
    def wait():
        result.append(clarify.wait_for_response('qa-stopped', 5))
        done.set()
    worker = threading.Thread(target=wait)
    worker.start()
    try:
        request = MagicMock()
        request.match_info = {'run_id': 'qa-run'}
        response = asyncio.run(adapter._handle_stop_run(request))
        assert response.status == 200
        assert done.wait(1)
        assert not clarify.has_pending('qa-stop')
        assert clarify.has_pending('qa-other')
        assert result == ['']
    finally:
        clarify.clear_session('qa-stop')
        clarify.clear_session('qa-other')
        worker.join(6)


def test_waiting_for_clarify_counts_as_active_work():
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    adapter._run_statuses['qa-run'] = {'status': 'waiting_for_clarify'}
    assert adapter._readiness_work_counts()[0] == 1
