import base64
import contextlib
import hashlib
import hmac
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('activation', Path(__file__).with_name('activate-shared.py'))
activation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(activation)
# Fixture: the owner and the first private workspace. Later workspaces join the
# live registry without changing what these tests assert.
registry = [w for w in json.loads((Path(__file__).parents[1]/'docs/ops/workspaces.json').read_text())['workspaces'] if w['id'] in ('owner','gf')]

class ActivationTest(unittest.TestCase):
    def test_health_failure_restores_pointer_config_and_services(self):
        with patch.object(activation,'point') as point, patch.object(activation,'patch') as edit, patch.object(activation,'run'), patch.object(activation,'restart') as restart, patch.object(activation,'wait_healthy',side_effect=[RuntimeError('bad build'),None]):
            with self.assertRaisesRegex(RuntimeError,'bad build'):
                activation.activate_transaction(registry,Path('/new'),{'/unit':'new'},Path('/old'),{'/unit':'old'})
            self.assertEqual([c.args[0] for c in point.call_args_list],[Path('/new'),Path('/old')])
            self.assertEqual(edit.call_args_list[-1].args,('/unit','old'))
            self.assertEqual(restart.call_count,2)

    def test_success_never_rolls_back(self):
        with patch.object(activation,'point') as point, patch.object(activation,'patch'), patch.object(activation,'run'), patch.object(activation,'restart'), patch.object(activation,'wait_healthy'):
            activation.activate_transaction(registry,Path('/new'),{},Path('/old'),{})
            point.assert_called_once_with(Path('/new'))

    def test_all_runtime_code_uses_one_release(self):
        configs = activation.dropins(registry)
        self.assertEqual(len(configs), 3)
        for content in configs.values():
            self.assertIn('/opt/tiller-releases/current', content)
            self.assertNotIn('/opt/tiller-gf', content)
        private = next(c for p,c in configs.items() if 'tiller-gf.service.d' in str(p))
        self.assertIn('BindReadOnlyPaths=\n', private)
        self.assertIn('BindPaths=/home/tiller-gf /run/tiller-gf:/run/private', private)
        self.assertNotIn('PrivateNetwork=', private)  # preserve existing sandbox

    def test_any_pending_work_defers_deployment(self):
        for field in ['activeTurns','staleTurns','approvals','clarifies','pending','draining']:
            with self.subTest(field=field), patch.object(activation,'request',return_value=(200,{field:1})):
                with self.assertRaisesRegex(AssertionError, 'active work'):
                    activation.idle(registry[0])

    def test_unavailable_status_cannot_restart(self):
        with patch.object(activation,'request',return_value=(503,{})):
            with self.assertRaises(AssertionError): activation.idle(registry[0])

    def test_quiet_owner_passes(self):
        with patch.object(activation,'request',return_value=(200,{'activeTurns':0})):
            activation.idle(registry[0])

    def test_restart_is_one_systemd_transaction(self):
        # Broker and its Requires= dependent must be in the SAME restart job set, broker first.
        with tempfile.TemporaryDirectory() as tmp, patch.object(activation,'run') as run, patch.object(activation,'CURRENT',Path(tmp)):
            (Path(tmp)/'docs/ops').mkdir(parents=True)
            (Path(tmp)/'docs/ops/workspace-code.py').write_text('')
            activation.restart(registry)
            restarts=[list(c.args[2:]) for c in run.call_args_list if c.args[:2]==('systemctl','restart')]
            self.assertEqual(len(restarts),1, run.call_args_list)
            units=restarts[0]
            self.assertEqual(sorted(units),['tiller-gf-code.service','tiller-gf-model.service','tiller-gf.service','tiller.service'])
            self.assertLess(units.index('tiller-gf-model.service'), units.index('tiller-gf.service'))
            self.assertEqual(run.call_args_list[0].args[:2],('systemctl','reset-failed'))

    def test_restart_without_code_jail_skips_code_units(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(activation,'run') as run, patch.object(activation,'CURRENT',Path(tmp)):
            activation.restart(registry)
            restarts=[list(c.args[2:]) for c in run.call_args_list if c.args[:2]==('systemctl','restart')]
            self.assertEqual(restarts,[['tiller-gf-model.service','tiller.service','tiller-gf.service']])

    def test_rollback_reports_original_error_before_restore(self):
        out=io.StringIO()
        with patch.object(activation,'point'), patch.object(activation,'patch'), patch.object(activation,'run'), patch.object(activation,'restart'), \
             patch.object(activation,'wait_healthy',side_effect=[RuntimeError('bad build'),None]), \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(RuntimeError,'bad build'):
                activation.activate_transaction(registry,Path('/new'),{},Path('/old'),{})
        text=out.getvalue()
        self.assertIn('Activation failed: RuntimeError: bad build', text)
        self.assertLess(text.index('bad build'), text.index('previous services restored'))

    def test_rollback_health_failure_does_not_mask_original_error(self):
        out=io.StringIO()
        with patch.object(activation,'point'), patch.object(activation,'patch'), patch.object(activation,'run'), patch.object(activation,'restart'), \
             patch.object(activation,'wait_healthy',side_effect=[RuntimeError('bad build'),RuntimeError('still down')]), \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(RuntimeError,'still down'):
                activation.activate_transaction(registry,Path('/new'),{},Path('/old'),{})
        self.assertIn('bad build', out.getvalue())

def release(base, stamp, label='shared'):
    path = Path(base) / f'{stamp}-{label}-{stamp % 16**8:08x}'
    (path / 'dist').mkdir(parents=True)
    (path / 'server').mkdir()
    (path / 'dist/version.json').write_text(json.dumps({'buildId': str(stamp)}))
    return path

def record(base, stamp, **body):
    (Path(base) / f'activation-{stamp}.json').write_text(json.dumps({k: str(v) if isinstance(v, Path) else v for k, v in body.items()}))

@contextlib.contextmanager
def releases_dir():
    with tempfile.TemporaryDirectory() as tmp, patch.object(activation, 'BASE', Path(tmp)), patch.object(activation, 'CURRENT', Path(tmp) / 'current'):
        yield Path(tmp)

def go_live(base, path):
    (base / 'current').unlink(missing_ok=True)
    (base / 'current').symlink_to(path)

class AtomicPatchTest(unittest.TestCase):
    def test_unit_files_are_written_directly_never_through_a_helper(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(activation.subprocess, 'run', side_effect=AssertionError('no helper may run')):
            unit = Path(tmp) / 'tiller.service.d' / '90-shared-release.conf'
            activation.patch(unit, '[Service]\nA=1\n')
            self.assertEqual(unit.read_text(), '[Service]\nA=1\n')
            self.assertEqual(unit.stat().st_mode & 0o777, 0o644)
            activation.patch(unit, '[Service]\nA=2\n')
            self.assertEqual(unit.read_text(), '[Service]\nA=2\n')
            self.assertEqual(sorted(p.name for p in unit.parent.iterdir()), ['90-shared-release.conf'])  # no temp left behind
        # Nothing under /usr/local/bin (writable by a non-root account on the VPS) is executed by root.
        self.assertNotRegex(Path(activation.__file__).read_text(), r"\[\s*'/usr/local/bin/")

    def test_unchanged_unit_is_not_rewritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            unit = Path(tmp) / 'x.conf'
            activation.patch(unit, 'same\n')
            before = unit.stat().st_ino
            activation.patch(unit, 'same\n')
            self.assertEqual(unit.stat().st_ino, before)

    def test_existing_mode_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            unit = Path(tmp) / 'x.conf'
            unit.write_text('old\n'); os.chmod(unit, 0o600)
            activation.patch(unit, 'new\n')
            self.assertEqual(unit.stat().st_mode & 0o777, 0o600)

class CredentialTest(unittest.TestCase):
    def test_session_credential_carries_issue_time_and_verifies(self):
        with tempfile.NamedTemporaryFile('w', suffix='.env') as env:
            env.write('TILLER_TOKEN=unit-test-signing-value\n'); env.flush()
            before = int(time.time() * 1000)
            token = activation.credential({'env': env.name})
            version, expiry, nonce, signature = token.split('.')
            self.assertEqual(version, 'ts1')
            issued = int(nonce.split('~')[0], 36)
            self.assertTrue(before <= issued <= int(time.time() * 1000))
            self.assertEqual(int(expiry), issued + 600000)
            expected = base64.urlsafe_b64encode(hmac.new(b'unit-test-signing-value', token.rsplit('.', 1)[0].encode(), hashlib.sha256).digest()).decode().rstrip('=')
            self.assertEqual(signature, expected)
            deploy = activation.credential({'env': env.name}, deploy=True).split('.')
            self.assertEqual((deploy[0], deploy[2], len(deploy)), ('ts2', 'deploy', 5))

class RollbackTargetTest(unittest.TestCase):
    def test_previous_of_the_live_release_is_the_target(self):
        with releases_dir() as base:
            a, b, c = (release(base, 1790000000000 + i) for i in range(3))
            record(base, 100, previous=a, release=b, result='activated')
            record(base, 200, previous=b, release=c, result='activated')
            go_live(base, c)
            self.assertEqual(activation.rollback_target(c), b)

    def test_failed_activation_is_skipped(self):
        with releases_dir() as base:
            a, b, c = (release(base, 1790000000000 + i) for i in range(3))
            record(base, 100, previous=a, release=b, result='activated')
            record(base, 200, previous=b, release=c, result='failed')
            go_live(base, b)
            self.assertEqual(activation.rollback_target(b), a)

    def test_legacy_records_without_release_still_work(self):
        with releases_dir() as base:
            a, b = (release(base, 1790000000000 + i) for i in range(2))
            record(base, 100, previous=a)
            record(base, 200, previous=b)  # a reverted activation: previous is what is live
            go_live(base, b)
            self.assertEqual(activation.rollback_target(b), a)

    def test_second_rollback_undoes_the_first(self):
        with releases_dir() as base:
            a, b = (release(base, 1790000000000 + i) for i in range(2))
            record(base, 100, previous=a, release=b, result='activated')
            record(base, 200, previous=b, release=a, kind='rollback', result='activated')
            go_live(base, a)
            self.assertEqual(activation.rollback_target(a), b)

    def test_missing_or_pruned_target_is_none(self):
        with releases_dir() as base:
            b = release(base, 1790000000001)
            record(base, 100, previous=str(base / '1790000000000-shared-0badf00d'), release=b, result='activated')
            go_live(base, b)
            self.assertIsNone(activation.rollback_target(b))

class PruneTest(unittest.TestCase):
    def test_keeps_live_previous_activated_newest_and_busy(self):
        with releases_dir() as base, patch.object(activation, 'releases_in_use', return_value=set()) as busy:
            r = [release(base, 1790000000000 + i) for i in range(9)]
            odd = base / 'tiller-old'; odd.mkdir()          # not a release name: never touched
            (base / 'deploy.lock').write_text('')
            record(base, 100, previous=r[3], release=r[4], result='activated')
            go_live(base, r[4])
            busy.return_value = {r[1]}
            with contextlib.redirect_stdout(io.StringIO()):
                removed = activation.prune(keep={r[0]})
            # r0 kept (being activated), r1 busy, r3 previous, r4 live, r6-r8 newest.
            self.assertEqual(removed, [r[2], r[5]])
            self.assertEqual(sorted(p.name for p in base.iterdir() if p.is_dir() and not p.is_symlink()),
                             sorted([r[0].name, r[1].name, r[3].name, r[4].name, r[6].name, r[7].name, r[8].name, 'tiller-old']))
            self.assertTrue((base / 'deploy.lock').exists())

    def test_dry_run_deletes_nothing(self):
        with releases_dir() as base, patch.object(activation, 'releases_in_use', return_value=set()):
            r = [release(base, 1790000000000 + i) for i in range(6)]
            go_live(base, r[5])
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                removed = activation.prune(dry_run=True)
            self.assertEqual(removed, r[:3])
            self.assertTrue(all(p.exists() for p in r))
            self.assertIn('would prune ' + r[0].name, out.getvalue())

    def test_other_release_labels_are_releases_too(self):
        self.assertTrue(activation.RELEASE_NAME.match('1791215726560-attachments-b80ed968'))
        for name in ['current', 'next-123', 'activation-1.json', '1791215726560-shared-b80ed96', '../1791215726560-shared-b80ed968']:
            self.assertFalse(activation.RELEASE_NAME.match(name), name)

class ActivateTest(unittest.TestCase):
    def run_activation(self, base, target, env=None, failing=False, kind='activation'):
        calls = {}
        transaction = patch.object(activation, 'activate_transaction', side_effect=RuntimeError('bad build') if failing else None)
        with patch.object(activation, 'workspaces_for', return_value=registry), patch.object(activation, 'idle'), \
             patch.object(activation, 'release_dropins', return_value={}), patch.object(activation, 'request', return_value=(200, {'ready': True})), \
             transaction as tx, patch.object(activation, 'prune') as prune, patch.dict(os.environ, env or {}, clear=False), \
             contextlib.redirect_stdout(io.StringIO()):
            os.environ.pop('TILLER_PRUNE_RELEASES', None) if not env else None
            try: activation.main([str(target)] if kind == 'activation' else ['--rollback'])
            finally: calls.update(tx=tx, prune=prune)
        return calls

    def test_pruning_is_off_unless_the_owner_opts_in(self):
        with releases_dir() as base:
            a, b = release(base, 1790000000000), release(base, 1790000000001)
            go_live(base, a)
            self.assertFalse(self.run_activation(base, b)['prune'].called)
            go_live(base, a)
            calls = self.run_activation(base, b, env={'TILLER_PRUNE_RELEASES': '1'})
            calls['prune'].assert_called_once_with(keep={b, a})

    def test_record_names_release_and_outcome(self):
        with releases_dir() as base:
            a, b = release(base, 1790000000000), release(base, 1790000000001)
            go_live(base, a)
            self.run_activation(base, b)
            body = json.loads(next(base.glob('activation-*.json')).read_text())
            self.assertEqual((body['previous'], body['release'], body['kind'], body['result']), (str(a), str(b), 'activation', 'activated'))

    def test_failed_activation_is_recorded_as_failed(self):
        with releases_dir() as base:
            a, b = release(base, 1790000000000), release(base, 1790000000001)
            go_live(base, a)
            with self.assertRaisesRegex(RuntimeError, 'bad build'):
                self.run_activation(base, b, failing=True)
            self.assertEqual(json.loads(next(base.glob('activation-*.json')).read_text())['result'], 'failed')

    def test_rollback_reactivates_the_previous_release_through_the_same_transaction(self):
        with releases_dir() as base:
            a, b = release(base, 1790000000000), release(base, 1790000000001)
            record(base, 100, previous=a, release=b, result='activated')
            go_live(base, b)
            calls = self.run_activation(base, None, kind='rollback')
            workspaces, target, changes, previous, saved = calls['tx'].call_args.args
            self.assertEqual((target, previous), (a, b))
            rollback = [json.loads(p.read_text()) for p in base.glob('activation-*.json') if json.loads(p.read_text()).get('kind') == 'rollback']
            self.assertEqual(len(rollback), 1)

    def test_rollback_refuses_the_live_release_and_unknown_names(self):
        with releases_dir() as base:
            a = release(base, 1790000000000)
            go_live(base, a)
            with self.assertRaisesRegex(AssertionError, 'already live'):
                activation.main(['--rollback', a.name])
            with self.assertRaisesRegex(AssertionError, 'not a release'):
                activation.main(['--rollback', '../etc'])
            with self.assertRaisesRegex(AssertionError, 'No earlier release'):
                activation.main(['--rollback'])

    def test_usage_errors(self):
        for argv in [[], ['--dry-run'], ['a', 'b'], ['--rollback', '--check'], ['--bogus', 'x']]:
            with self.subTest(argv=argv), self.assertRaises(SystemExit):
                activation.main(argv)

    def test_forced_rollback_proceeds_past_a_dead_status_endpoint(self):
        with releases_dir() as base:
            a, b = release(base, 1790000000000), release(base, 1790000000001)
            record(base, 100, previous=a, release=b, result='activated')
            go_live(base, b)
            with patch.object(activation, 'workspaces_for', return_value=registry), patch.object(activation, 'idle', side_effect=ConnectionRefusedError()), \
                 patch.object(activation, 'release_dropins', return_value={}), patch.object(activation, 'request', side_effect=ConnectionRefusedError()), \
                 patch.object(activation, 'activate_transaction') as tx, contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(ConnectionRefusedError):
                    activation.main(['--rollback'])
                self.assertFalse(tx.called)
                activation.main(['--rollback', '--force'])
                self.assertEqual(tx.call_args.args[1], a)

if __name__ == '__main__': unittest.main()
