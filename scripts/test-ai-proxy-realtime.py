"""Guards the realtime route in the live ai-proxy.

The proxy is a single unversioned file that only exists on the VPS, so these
checks SKIP on a dev box. The one that matters most is route order: if
`/v1/realtime/calls` is ever declared after the `/v1/{path:path}` catchall,
Starlette routes the request into proxy_request and every voice call silently
degrades to `Unknown provider for model None` with no error anywhere.
"""
import ast
import importlib.util
import pathlib
import sys
import unittest
from importlib.machinery import SourceFileLoader

PROXY = pathlib.Path("/usr/local/bin/ai-proxy")
BEGIN = "# === TILLER REALTIME SIGNALLING ROUTE (begin) ==="
END = "# === TILLER REALTIME SIGNALLING ROUTE (end) ==="
ROUTE = '@app.post("/v1/realtime/calls")'
CATCHALL = '@app.post("/v1/{path:path}")'


@unittest.skipUnless(PROXY.exists(), "ai-proxy is only present on the VPS")
class Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = PROXY.read_text(encoding="utf-8")

    def test_route_is_declared_before_the_catchall(self):
        self.assertIn(ROUTE, self.src)
        self.assertLess(self.src.index(ROUTE), self.src.index(CATCHALL),
                        "realtime route would be shadowed by the catchall")

    def test_block_is_exactly_one_marker_delimited_region(self):
        self.assertEqual(self.src.count(BEGIN), 1)
        self.assertEqual(self.src.count(END), 1)
        # --revert relies on these closing the region cleanly.
        self.assertLess(self.src.index(BEGIN), self.src.index(ROUTE))
        self.assertLess(self.src.index(ROUTE), self.src.index(END))

    def test_module_imports_and_exposes_the_route(self):
        loader = SourceFileLoader("aiproxy_guard", str(PROXY))
        spec = importlib.util.spec_from_loader("aiproxy_guard", loader)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["aiproxy_guard"] = mod
        spec.loader.exec_module(mod)
        paths = [getattr(r, "path", None) for r in mod.app.routes]
        self.assertIn("/v1/realtime/calls", paths)
        self.assertLess(paths.index("/v1/realtime/calls"), paths.index("/v1/{path:path}"))

    def test_model_namespace_policy(self):
        self.assertIn('_REALTIME_FAMILY = "gpt-realtime"', self.src)
        # OpenRouter must never be reachable through this route.
        self.assertIn("openrouter_paid", self.src.split(BEGIN)[1].split(END)[0])

    def test_model_level_403_is_denied_locally_before_any_key_culling(self):
        """A per-key entitlement 403 must be handled by the route-local deny
        BEFORE the generic (401, 403) branch that can mark_key_dead. Order is the
        whole safety property: mark_key_dead removes the key from the shared pool
        and quarantines it, so getting this wrong would cull healthy keys for
        every other lane while chasing a model-specific 403."""
        body = self.src.split(BEGIN)[1].split(END)[0]
        deny_at = body.index("_realtime_deny[(model, key)]")
        cull_at = body.index("if resp.status_code in (401, 403):")
        self.assertLess(deny_at, cull_at, "entitlement 403 must be classified before the culling branch")
        self.assertLess(body.index("_RT_MODEL_NOT_FOUND_MARKERS"), cull_at)
        # And the culling branch must be gated, never unconditional.
        self.assertIn("dead_marked", body)


if __name__ == "__main__":
    unittest.main()
