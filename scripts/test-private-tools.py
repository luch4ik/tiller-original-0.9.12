import json
import os
from pathlib import Path
import runpy
import sys
import types
import unittest
from unittest.mock import patch

class Tests(unittest.TestCase):
    def test_platform_registration_and_wire_result(self):
        registered={}
        registry=types.SimpleNamespace(register=lambda **kw:registered.update({kw['name']:kw}))
        config=types.ModuleType('hermes_cli.tools_config');config.CONFIGURABLE_TOOLSETS=[]
        module=types.ModuleType('tools.registry');module.registry=registry
        with patch.dict(sys.modules,{'tools.registry':module,'hermes_cli.tools_config':config}),patch.dict(os.environ,{'TILLER_ISOLATED_CHAT':'1','TILLER_STATE_DIR':'/synthetic/state'}),patch.object(Path,'home',side_effect=RuntimeError('No home in sandbox')):
            scope=runpy.run_path(str(Path(__file__).resolve().parents[1]/'docs/ops/private-tools.py'))
            self.assertEqual(config.CONFIGURABLE_TOOLSETS[0][0],'tiller_private')
            self.assertEqual(set(registered),{'private_document_read','private_web','workspace_code'})
            result=scope['safe_call'](lambda args:{'content':'synthetic'}, {})
            self.assertIsInstance(result,str)
            self.assertEqual(json.loads(result),{'content':'synthetic'})
            def invalid(args):raise ValueError('Invalid fixture')
            self.assertEqual(json.loads(scope['safe_call'](invalid,{})),{'error':'Invalid fixture'})

if __name__=='__main__':unittest.main()
