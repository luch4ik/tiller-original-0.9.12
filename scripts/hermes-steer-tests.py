import asyncio
import json
from unittest.mock import AsyncMock, MagicMock
from aiohttp import web
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter

def fixture(body=None):
    adapter = APIServerAdapter(PlatformConfig(enabled=True, extra={}))
    adapter._check_auth = MagicMock(return_value=None)
    request = MagicMock()
    request.match_info = {"run_id": "qa-run"}
    request.json = AsyncMock(return_value=body if body is not None else {"input": "correction"})
    agent = MagicMock()
    agent.redirect.return_value = True
    adapter._active_run_agents["qa-run"] = agent
    adapter._run_statuses["qa-run"] = {"status": "running"}
    return adapter, request, agent

def test_auth_is_checked_before_body_or_agent():
    adapter, request, agent = fixture()
    adapter._check_auth.return_value = web.json_response({}, status=401)
    assert asyncio.run(adapter._handle_steer_run(request)).status == 401
    request.json.assert_not_called()
    agent.redirect.assert_not_called()

def test_accepted_steer_uses_native_redirect():
    adapter, request, agent = fixture()
    response = asyncio.run(adapter._handle_steer_run(request))
    assert response.status == 200
    assert json.loads(response.text)["accepted"] is True
    agent.redirect.assert_called_once_with("correction")
    agent.steer.assert_not_called()

def test_invalid_and_nonrunning_requests_are_rejected():
    for body in [[], {"input": " "}, {"input": 12}, {"input": "x" * 100001}]:
        adapter, request, agent = fixture(body)
        assert asyncio.run(adapter._handle_steer_run(request)).status == 400
        agent.redirect.assert_not_called()
    for status in ["queued", "completed", "stopping", "waiting_for_clarify", "waiting_for_approval"]:
        adapter, request, agent = fixture()
        adapter._run_statuses["qa-run"]["status"] = status
        assert asyncio.run(adapter._handle_steer_run(request)).status == 409
        agent.redirect.assert_not_called()

def test_finish_race_is_not_reported_as_delivered():
    adapter, request, agent = fixture()
    agent.redirect.return_value = False
    assert asyncio.run(adapter._handle_steer_run(request)).status == 409
