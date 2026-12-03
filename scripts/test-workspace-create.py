import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('provision',Path(__file__).with_name('workspace-create.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class ProvisionTest(unittest.TestCase):
    def test_rejects_injection_and_existing_reserved_identity(self):
        for name in ['gf','root','../foo','x;id','abc\nUser=root','A']:
            with self.assertRaises(ValueError):m.identity(name,'alice.example.invalid')
        for domain in ['example.com','a.example.invalid\n{}','a.b.example.invalid','alice.legacy.example.invalid']:
            with self.assertRaises(ValueError):m.identity('alice',domain)
    def test_new_user_has_no_owner_integrations_or_data(self):
        w=m.identity('alice','alice.example.invalid');c=m.private_config(w,'fixture')
        self.assertEqual(c['mcp_servers'],{})
        # Fallbacks stay on this workspace's own broker and key, never another route.
        for fb in c['fallback_providers']:
            self.assertEqual((fb['base_url'],fb['api_key']),('http://127.0.0.1:8663/v1','fixture'))
        for task in c['auxiliary'].values():
            self.assertEqual(task['provider'],'main');self.assertNotIn('base_url',task)
        self.assertNotIn('terminal',c['toolsets'])
        self.assertNotIn('/home/tiller-gf',str(c))
        self.assertNotIn('devicesUrl',str(c))
    def test_shared_code_and_independent_sandbox(self):
        w=m.identity('alice','alice.example.invalid');units=m.units(w)
        service=units[w['service']]
        for line in ['PrivateNetwork=yes','NoNewPrivileges=yes','ProtectProc=invisible','BindPaths=/home/tiller-alice /run/tiller-alice:/run/private']:
            self.assertIn(line,service)
        self.assertIn('/opt/tiller-releases/current:/app',service)
        # The voice bridge arrives as a socket, like the model broker; `-` keeps
        # the unit startable while the bridge is stopped.
        self.assertIn('BindReadOnlyPaths=-/run/tiller-voice-bridge:/run/voice',service)
        self.assertNotIn('/opt/tiller-gf',service)
        self.assertNotIn('\\n',service)
        self.assertIn('SupplementaryGroups=tiller-alice-model',units[w['brokerService']])
        self.assertIn('StateDirectory=tiller-alice-model',units[w['brokerService']])
        self.assertIn('Environment=TILLER_BROKER_STATE=tiller-alice-model',units[w['brokerService']])

if __name__=='__main__':unittest.main()
