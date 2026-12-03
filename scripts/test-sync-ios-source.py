"""The isolated iOS build receives resources without local settings or secrets."""
import importlib.util
import pathlib
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('ios_sync', pathlib.Path(__file__).with_name('sync-ios-source.py'))
ios_sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ios_sync)


class IosSyncTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='tiller-ios-sync-test-')
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name) / 'source'
        self.target = pathlib.Path(temporary.name) / 'target'
        self.target.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.target)], check=True)
        for relative in ios_sync.BUILD_FILES:
            self.write(relative, b'build config\n')

    def write(self, relative, content):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def test_resources_and_workflow_travel_without_private_files(self):
        resources = {
            'mobile/iosApp/iosApp/PrivacyInfo.xcprivacy': b'<plist/>',
            'mobile/iosApp/iosApp/Assets.xcassets/Contents.json': b'{}',
            'mobile/iosApp/iosApp/Assets.xcassets/icon.png': b'\x89PNG\x00\xff',
            'mobile/composeApp/src/commonMain/composeResources/font/a.ttf': b'\x00\xfffont',
        }
        for name, data in resources.items():
            self.write(name, data)
        for name in ('mobile/local.properties', 'server/.env', 'mobile/iosApp/iosApp/private.key'):
            self.write(name, b'not for the build')
        changed = ios_sync.sync(self.root, self.target, dry_run=True)
        self.assertFalse((self.target / 'mobile').exists())
        self.assertIn('.github/workflows/ios.yml', changed)
        ios_sync.sync(self.root, self.target)
        for name, data in resources.items():
            self.assertEqual((self.target / name).read_bytes(), data)
        self.assertFalse((self.target / 'mobile/local.properties').exists())
        self.assertFalse((self.target / 'server').exists())
        self.assertFalse((self.target / 'mobile/iosApp/iosApp/private.key').exists())

    def test_dirty_target_is_preserved(self):
        marker = self.target / 'work-in-progress.txt'
        marker.write_text('keep this')
        with self.assertRaisesRegex(RuntimeError, 'pending changes'):
            ios_sync.sync(self.root, self.target)
        self.assertEqual(marker.read_text(), 'keep this')
        self.assertFalse((self.target / 'mobile').exists())

    def test_source_symlink_outside_checkout_is_rejected_before_writes(self):
        external = self.target.parent / 'external.kt'
        external.write_text('private')
        source = self.root / 'mobile/iosApp/iosApp/linked.kt'
        source.parent.mkdir(parents=True)
        source.symlink_to(external)
        with self.assertRaisesRegex(RuntimeError, 'Source escapes'):
            ios_sync.sync(self.root, self.target)
        self.assertFalse((self.target / 'mobile').exists())


if __name__ == '__main__':
    unittest.main()
