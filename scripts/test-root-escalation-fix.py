"""docs/ops/root-escalation-fix.sh against a scratch tree, run as root inside an
unprivileged user namespace (`unshare --map-auto --map-root-user`), so real
ownership changes are exercised without touching the host. Skips where user
namespaces or subordinate id ranges are unavailable."""
import fcntl
import os
from pathlib import Path
import pwd
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'docs/ops/root-escalation-fix.sh'
INSIDE = '--inside-namespace'

def tree(base, uid, other):
    """uid = the account being replaced; other = some unrelated account."""
    def make(path, owner, group, mode=0o644, directory=False):
        path = base / path
        if directory: path.mkdir(parents=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(path.name)
        os.chown(path, owner, group); os.chmod(path, mode)
        return path
    make('bin', uid, uid, 0o755, directory=True)
    make('bin/tool', uid, uid, 0o755)
    make('bin/rootfile', 0, 0)
    make('bin/gf', other, other)
    make('bin/mixed', uid, other)
    make('bin/grouponly', other, uid)
    make('bin/keep', uid, uid)
    os.symlink('tool', base / 'bin/link'); os.lchown(base / 'bin/link', uid, uid)
    make('releases', 0, 0, 0o755, directory=True)
    make('releases/deploy.lock', 0, 0)
    make('releases/r1/file', uid, uid)
    os.chown(base / 'releases/r1', uid, uid)

class RootEscalationFix(unittest.TestCase):
    def setUp(self):
        self.account = os.environ['ESCALATION_TEST_USER']
        self.uid = pwd.getpwnam(self.account).pw_uid
        self.other = self.uid + 1
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        tree(self.base, self.uid, self.other)
        self.env = {**os.environ, 'TILLER_ESCALATION_USER': self.account, 'MANIFEST_DIR': str(self.base),
                    'TILLER_ESCALATION_PRESERVE': str(self.base / 'bin/keep')}

    def tearDown(self): self.tmp.cleanup()

    def script(self, *args):
        return subprocess.run(['bash', str(SCRIPT), *args], env=self.env, capture_output=True, text=True)

    def owner(self, path):
        info = os.lstat(self.base / path)
        return info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)

    def test_plan_changes_nothing_and_counts_only_the_account(self):
        before = {p: self.owner(p) for p in ['bin', 'bin/tool', 'bin/mixed']}
        result = self.script('plan', str(self.base / 'bin'), str(self.base / 'releases'))
        self.assertEqual(result.returncode, 0, result.stderr)
        # bin, bin/tool, bin/mixed, bin/grouponly, bin/link, releases/r1, releases/r1/file
        self.assertIn('7 entries would change', result.stdout)
        self.assertIn('(left alone)', result.stdout)
        self.assertIn('preserved', result.stdout)
        self.assertEqual(before, {p: self.owner(p) for p in before})

    def test_apply_then_rollback_is_exact(self):
        paths = ['bin', 'bin/tool', 'bin/link', 'bin/mixed', 'bin/grouponly', 'bin/gf', 'bin/keep', 'bin/rootfile', 'releases/r1', 'releases/r1/file']
        before = {p: self.owner(p) for p in paths}
        result = self.script('apply', str(self.base / 'bin'), str(self.base / 'releases'))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        u, o = self.uid, self.other
        self.assertEqual(self.owner('bin')[:2], (0, 0))
        self.assertEqual(self.owner('bin/tool'), (0, 0, 0o755))
        self.assertEqual(self.owner('bin/link')[:2], (0, 0))      # the link itself...
        self.assertEqual(self.owner('bin/mixed')[:2], (0, o))     # only nvx's half changes
        self.assertEqual(self.owner('bin/grouponly')[:2], (o, 0))
        self.assertEqual(self.owner('bin/gf')[:2], (o, o))        # other accounts untouched
        self.assertEqual(self.owner('bin/keep')[:2], (u, u))      # preserved
        self.assertEqual(self.owner('releases/r1/file')[:2], (0, 0))
        manifest = next(self.base.glob('root-escalation-fix-*.manifest'))
        self.assertEqual(stat.S_IMODE(manifest.stat().st_mode), 0o600)
        self.assertIn('rollback', result.stdout)
        rolled = self.script('rollback', str(manifest))
        self.assertEqual(rolled.returncode, 0, rolled.stderr)
        self.assertEqual(before, {p: self.owner(p) for p in paths})

    def test_setuid_files_are_refused(self):
        os.chmod(self.base / 'bin/tool', 0o4755)
        self.assertEqual(self.script('plan', str(self.base / 'bin')).returncode, 3)
        result = self.script('apply', str(self.base / 'bin'))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('REFUSE', result.stdout)
        self.assertEqual(self.owner('bin/tool')[:2], (self.uid, self.uid))
        self.assertEqual(list(self.base.glob('*.manifest')), [])

    def test_a_running_deployment_blocks_apply(self):
        with open(self.base / 'releases/deploy.lock') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            result = self.script('apply', str(self.base / 'releases'))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('is held', result.stdout + result.stderr)
        self.assertEqual(self.owner('releases/r1/file')[:2], (self.uid, self.uid))

if __name__ == '__main__':
    if INSIDE in sys.argv:
        sys.argv.remove(INSIDE)
        unittest.main()
    elif os.geteuid() == 0:
        os.environ.setdefault('ESCALATION_TEST_USER', 'nobody')
        unittest.main()
    else:
        os.environ['ESCALATION_TEST_USER'] = pwd.getpwuid(os.getuid()).pw_name
        if not shutil.which('unshare'):
            print('skipped: unshare unavailable'); sys.exit(0)
        probe = subprocess.run(['unshare', '--map-auto', '--map-root-user', 'true'], capture_output=True)
        if probe.returncode != 0:
            print('skipped: no unprivileged user namespace with subordinate ids'); sys.exit(0)
        sys.exit(subprocess.run(['unshare', '--map-auto', '--map-root-user', sys.executable, __file__, INSIDE, *sys.argv[1:]]).returncode)
