"""Expose native active-turn redirect through the authenticated API. No restart."""
import difflib
import subprocess
from pathlib import Path

host = ["ssh", "example-vps"]
target = "/usr/local/lib/hermes-agent/gateway/platforms/api_server.py"
old = subprocess.check_output(host + ["cat " + target], text=True)
new = old
route = '            ("POST", "/v1/runs/{run_id}/stop", self._handle_stop_run),'
if '("POST", "/v1/runs/{run_id}/steer"' not in new:
    assert new.count(route) == 1
    new = new.replace(route, route + '\n            ("POST", "/v1/runs/{run_id}/steer", self._handle_steer_run),')
handler = '''    async def _handle_steer_run(self, request: "web.Request") -> "web.Response":
        """Redirect only a live turn; rejection preserves the caller draft."""
        auth_err = self._check_auth(request)
        if auth_err is not None:
            return auth_err
        run_id = request.match_info["run_id"]
        try:
            body = await request.json()
        except (ValueError, TypeError):
            return web.json_response(_openai_error("Expected JSON input"), status=400)
        text = body.get("input") if isinstance(body, dict) else None
        if not isinstance(text, str) or not text.strip() or len(text) > 100000:
            return web.json_response(_openai_error("Expected nonempty text up to 100000 characters"), status=400)
        agent = self._active_run_agents.get(run_id)
        state = self._run_statuses.get(run_id, {}).get("status")
        if agent is None or run_id in self._stopping_run_ids or state != "running":
            return web.json_response(_openai_error("Turn is not ready for steering; send as a new message", code="turn_not_steerable"), status=409)
        # redirect handles model-request cancellation and safe tool boundaries.
        # Plain steer only drains after tools, so it can silently lose a correction
        # when the model is already producing its final answer.
        accepted = agent.redirect(text)
        if not accepted:
            return web.json_response(_openai_error("Turn finished before steering; send as a new message", code="turn_not_steerable"), status=409)
        return web.json_response({"run_id": run_id, "accepted": True})

'''
anchor = '    async def _handle_stop_run(self, request: "web.Request") -> "web.Response":'
if "async def _handle_steer_run(" not in new:
    assert new.count(anchor) == 1
    new = new.replace(anchor, handler + anchor)
if new != old:
    diff = "".join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=target, tofile=target))
    result = subprocess.run(host + ["cd / && /usr/local/bin/apply_patch"], input=diff, text=True, capture_output=True)
    assert result.returncode == 0, "Remote patch failed"
    print("Steering endpoint staged; restart still required.")
test_target = "/usr/local/lib/hermes-agent/tests/gateway/test_tiller_steer.py"
tests = Path(__file__).with_name("hermes-steer-tests.py").read_text()
existing = subprocess.check_output(host + ["test ! -f " + test_target + " || cat " + test_target], text=True)
if existing != tests:
    diff = "".join(difflib.unified_diff(existing.splitlines(True), tests.splitlines(True), fromfile=test_target if existing else "/dev/null", tofile=test_target))
    result = subprocess.run(host + ["cd / && /usr/local/bin/apply_patch"], input=diff, text=True, capture_output=True)
    assert result.returncode == 0, "Test patch failed"
