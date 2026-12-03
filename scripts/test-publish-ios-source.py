"""Offline validation of the IPA-to-SideStore release metadata."""
import json
import pathlib
import plistlib
import subprocess
import sys
import tempfile
import unittest
import zipfile

PUBLISHER = pathlib.Path(__file__).with_name('publish-ios-source.py')

class PublisherTest(unittest.TestCase):
    def publish(self, bundle='online.luchik.helm'):
        temporary = tempfile.TemporaryDirectory(prefix='tiller-ios-test-')
        self.addCleanup(temporary.cleanup)
        root = pathlib.Path(temporary.name)
        ipa = root / 'input.ipa'
        with zipfile.ZipFile(ipa, 'w') as archive:
            archive.writestr('Payload/Tiller.app/Info.plist', plistlib.dumps({
                'CFBundleIdentifier': bundle, 'CFBundleShortVersionString': '0.9.2',
                'CFBundleVersion': '13', 'MinimumOSVersion': '16.0',
                'NSMicrophoneUsageDescription': 'Record your speech.',
            }))
        output = root / 'published'
        result = subprocess.run([sys.executable, str(PUBLISHER), str(ipa), '--output', str(output)], capture_output=True, text=True)
        return result, output

    def test_metadata_and_payload(self):
        result, output = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        source = json.loads((output / 'source.json').read_text())
        app = source['apps'][0]
        self.assertEqual(app['appPermissions']['privacy'], [{'name': 'Microphone', 'usageDescription': 'Record your speech.'}])
        release = app['versions'][0]
        latest = json.loads((output / 'latest.json').read_text())
        self.assertEqual(release['sha256'], latest['sha256'])
        self.assertEqual(release['buildVersion'], '13')
        self.assertEqual(release['size'], (output / 'Tiller-0.9.2-13.ipa').stat().st_size)
        self.assertTrue((output / 'icon.png').is_file())

    def test_wrong_identity_is_not_published(self):
        result, output = self.publish('example.wrong')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(output.exists())

if __name__ == '__main__':
    unittest.main()
