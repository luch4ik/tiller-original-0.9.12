"""Offline verification of native publishing signer-identity checks."""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

PUBLISHER = pathlib.Path(__file__).with_name('publish-native.sh')
DIGEST = 'a' * 64
OTHER_DIGEST = 'b' * 64


def package_badging(bundle):
    return f"package: name='{bundle}' versionCode='1' versionName='0.9.2' compileSdkVersionCodename='16'"


CAR = ('com.google.android.gms.car.application', None)
AUTO = ('online.luchik.helm.channel', 'auto')


def manifest_tree(*metas):
    """`aapt2 dump xmltree --file AndroidManifest.xml` as the real tool prints it."""
    lines = ['N: android=http://schemas.android.com/apk/res/android (line=2)', '  E: manifest (line=2)',
             '    A: package="online.luchik.helm" (Raw: "online.luchik.helm")', '      E: application (line=40)']
    for name, value in metas:
        lines.append('        E: meta-data (line=60)')
        lines.append(f'          A: http://schemas.android.com/apk/res/android:name(0x01010003)="{name}" (Raw: "{name}")')
        lines.append('          A: http://schemas.android.com/apk/res/android:resource(0x01010025)=@0x7f0f0002' if value is None
                     else f'          A: http://schemas.android.com/apk/res/android:value(0x01010024)="{value}" (Raw: "{value}")')
    return '\n'.join(lines)


def versioned_badging(bundle, code):
    return f"package: name='{bundle}' versionCode='{code}' versionName='0.9.{code}' compileSdkVersionCodename='16'"


class NativePublisherTest(unittest.TestCase):
    def run_publisher(self, candidate, published=None, candidate_badging='', published_badging='', *,
                      candidate_tree='', auto_published=None, auto_badging='', auto_code=None, phone_code=1, args=()):
        temporary = tempfile.TemporaryDirectory(prefix='tiller-native-test-')
        self.addCleanup(temporary.cleanup)
        root = pathlib.Path(temporary.name)
        tools = root / 'sdk' / 'build-tools' / '37.0.0'
        tools.mkdir(parents=True)
        signer = tools / 'apksigner'
        signer.write_text('''#!/usr/bin/env bash
if [ "$2" = "--print-certs" ]; then
  case "$3" in
    */tiller-native.apk) printf '%s\\n' "$TILLER_TEST_PUBLISHED_CERTS" ;;
    */tiller-native-auto.apk) printf '%s\\n' "$TILLER_TEST_AUTO_CERTS" ;;
    *) printf '%s\\n' "$TILLER_TEST_CANDIDATE_CERTS" ;;
  esac
fi
''')
        signer.chmod(0o755)
        badging = tools / 'aapt2'
        badging.write_text('''#!/usr/bin/env bash
if [ "$2" = "xmltree" ]; then target="$5"; kind=TREE; else target="$3"; kind=BADGING; fi
case "$target" in
  */tiller-native.apk) var="TILLER_TEST_PUBLISHED_$kind" ;;
  */tiller-native-auto.apk) var="TILLER_TEST_AUTO_$kind" ;;
  *) var="TILLER_TEST_CANDIDATE_$kind" ;;
esac
printf '%s\\n' "${!var:-}"
''')
        badging.chmod(0o755)
        distribution = root / '.local' / 'state' / 'tiller-deploy' / 'current' / 'dist'
        distribution.mkdir(parents=True)
        (distribution / 'tiller-native.json').write_text(json.dumps({'versionCode': phone_code}))
        if published is not None:
            (distribution / 'tiller-native.apk').write_bytes(b'published fixture')
        if auto_code is not None:
            (distribution / 'tiller-native-auto.json').write_text(json.dumps({'versionCode': auto_code, 'channel': 'auto'}))
        if auto_published is not None:
            (distribution / 'tiller-native-auto.apk').write_bytes(b'published auto fixture')
        apk = root / 'input.apk'
        apk.write_bytes(b'candidate fixture')
        environment = {
            **os.environ, 'HOME': str(root), 'ANDROID_HOME': str(root / 'sdk'),
            'TILLER_TEST_CANDIDATE_CERTS': candidate,
            'TILLER_TEST_PUBLISHED_CERTS': published or '',
            'TILLER_TEST_AUTO_CERTS': auto_published or '',
            'TILLER_TEST_CANDIDATE_BADGING': candidate_badging,
            'TILLER_TEST_PUBLISHED_BADGING': published_badging,
            'TILLER_TEST_AUTO_BADGING': auto_badging,
            'TILLER_TEST_CANDIDATE_TREE': candidate_tree,
        }
        result = subprocess.run(['bash', str(PUBLISHER), *args, str(apk)], env=environment, capture_output=True, text=True)
        # Nothing here may publish: refusals and dry runs never take the lock or write a feed.
        self.assertFalse((root / '.local' / 'state' / 'tiller-deploy' / 'lock').exists())
        self.assertFalse((distribution / 'tiller-native-auto.json').exists() and auto_code is None)
        return result.returncode, result.stdout + result.stderr

    def inspect_signers(self, candidate, published=None, candidate_badging='', published_badging='', **extra):
        code, output = self.run_publisher(candidate, published, candidate_badging, published_badging, **extra)
        self.assertEqual(code, 3, output)
        return output

    def test_legacy_signer_format(self):
        output = self.inspect_signers(f'Signer #1 certificate SHA-256 digest: {DIGEST}')
        self.assertIn('signature OK', output)
        self.assertIn('aapt2 badging unreadable', output)

    def test_scheme_signer_format_matches_legacy_published_identity(self):
        output = self.inspect_signers(
            f'V2 Signer: certificate SHA-256 digest: {DIGEST}',
            f'Signer #1 certificate SHA-256 digest: {DIGEST}',
        )
        self.assertIn('signature OK', output)

    def test_duplicate_schemes_share_one_identity(self):
        output = self.inspect_signers(
            f'V2 Signer: certificate SHA-256 digest: {DIGEST}\n'
            f'V3 Signer: certificate SHA-256 digest: {DIGEST.upper()}',
        )
        self.assertIn('signature OK', output)

    def test_changed_identity_is_rejected(self):
        output = self.inspect_signers(
            f'V2 Signer: certificate SHA-256 digest: {DIGEST}',
            f'Signer #1 certificate SHA-256 digest: {OTHER_DIGEST}',
        )
        self.assertIn('signer certificate differs', output)

    def test_unreadable_published_identity_is_rejected(self):
        output = self.inspect_signers(f'V2 Signer: certificate SHA-256 digest: {DIGEST}', 'unrecognized output')
        self.assertIn("could not read the published APK's signer certificate", output)

    def test_multiple_identities_are_rejected(self):
        output = self.inspect_signers(
            f'Signer #1 certificate SHA-256 digest: {DIGEST}\n'
            f'Signer #2 certificate SHA-256 digest: {OTHER_DIGEST}',
        )
        self.assertIn('could not read the signer certificate', output)

    def test_malformed_digest_is_rejected(self):
        output = self.inspect_signers('V2 Signer: certificate SHA-256 digest: abc123')
        self.assertIn('could not read the signer certificate', output)

    def test_sdk_codename_cannot_hide_a_different_package(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(
            certificate, certificate, package_badging('online.luchik.helm'), package_badging('example.other'),
        )
        self.assertIn('package online.luchik.helm differs from published example.other', output)

    def test_unreadable_published_package_is_rejected(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(certificate, certificate, package_badging('online.luchik.helm'))
        self.assertIn("could not read the published APK's package name", output)

    def test_matching_package_still_requires_a_newer_version(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        badging = package_badging('online.luchik.helm')
        output = self.inspect_signers(certificate, certificate, badging, badging)
        self.assertIn('versionCode 1 is not greater than the published 1', output)


    def test_plain_build_publishes_to_the_phone_feed(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        code, output = self.run_publisher(certificate, certificate, versioned_badging('online.luchik.helm', 5),
                                          versioned_badging('online.luchik.helm', 1), args=('--dry-run',))
        self.assertEqual(code, 0, output)
        self.assertIn('channel phone', output)
        self.assertIn('would publish tiller-native.apk + tiller-native.json', output)
        self.assertIn('"channel":"phone"', output)

    def test_auto_build_publishes_to_its_own_feed_first_time(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        code, output = self.run_publisher(certificate, certificate, versioned_badging('online.luchik.helm', 5),
                                          versioned_badging('online.luchik.helm', 9), candidate_tree=manifest_tree(CAR, AUTO),
                                          phone_code=9, args=('--dry-run',))
        # The auto feed does not exist yet and is independent of the phone feed's newer build.
        self.assertEqual(code, 0, output)
        self.assertIn('channel auto', output)
        self.assertIn('would publish tiller-native-auto.apk + tiller-native-auto.json', output)
        self.assertIn('"channel":"auto"', output)

    def test_auto_build_must_beat_the_auto_feed(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        badging = versioned_badging('online.luchik.helm', 40)
        output = self.inspect_signers(certificate, certificate, badging, badging, candidate_tree=manifest_tree(CAR, AUTO),
                                      auto_published=certificate, auto_badging=badging, auto_code=50)
        self.assertIn('versionCode 40 is not greater than the published 50', output)

    def test_auto_signer_must_match_the_published_auto_apk(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(certificate, certificate, candidate_tree=manifest_tree(CAR, AUTO),
                                      auto_published=f'V2 Signer: certificate SHA-256 digest: {OTHER_DIGEST}', auto_code=1)
        self.assertIn('signer certificate differs from the published APK tiller-native-auto.apk', output)

    def test_android_auto_build_without_marker_is_refused(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        badging = versioned_badging('online.luchik.helm', 5)
        output = self.inspect_signers(certificate, certificate, badging, versioned_badging('online.luchik.helm', 1),
                                      candidate_tree=manifest_tree(CAR))
        self.assertIn('Android Auto build without the channel marker', output)

    def test_marker_without_android_auto_entry_point_is_refused(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(certificate, certificate, versioned_badging('online.luchik.helm', 5),
                                      versioned_badging('online.luchik.helm', 1), candidate_tree=manifest_tree(AUTO))
        self.assertIn('no Android Auto entry point', output)

    def test_unknown_marker_is_refused(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(certificate, certificate, versioned_badging('online.luchik.helm', 5),
                                      versioned_badging('online.luchik.helm', 1),
                                      candidate_tree=manifest_tree(CAR, ('online.luchik.helm.channel', 'beta')))
        self.assertIn("unknown channel marker 'beta'", output)

    def test_channel_flag_only_asserts(self):
        certificate = f'V2 Signer: certificate SHA-256 digest: {DIGEST}'
        output = self.inspect_signers(certificate, certificate, versioned_badging('online.luchik.helm', 5),
                                      versioned_badging('online.luchik.helm', 1), candidate_tree=manifest_tree(CAR, AUTO),
                                      args=('--channel', 'phone', '--dry-run'))
        self.assertIn('the APK belongs to the auto channel but --channel phone was asked for', output)


if __name__ == '__main__':
    unittest.main()
