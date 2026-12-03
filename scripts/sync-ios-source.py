"""Stage mobile sources and resources in the private iOS build checkout."""
import argparse
import pathlib
import subprocess

BUILD_FILES = (
    '.github/workflows/ios.yml',
    'mobile/iosApp/project.yml',
    'mobile/build.gradle.kts',
    'mobile/settings.gradle.kts',
    'mobile/composeApp/build.gradle.kts',
    'mobile/gradle.properties',
    'mobile/iosApp/build-unsigned.sh',
)


def source_files(root):
    files = []
    # Resource bytes matter as much as Kotlin: icons, fonts, asset catalogs and
    # the required-reason manifest must reach the same build as their source.
    suffixes = {'.kt', '.swift', '.plist', '.xml', '.xcprivacy', '.json', '.png', '.ttf'}
    for relative in ('mobile/composeApp/src', 'mobile/iosApp/iosApp'):
        files.extend(p for p in (root / relative).rglob('*')
                     if p.is_file() and p.suffix in suffixes)
    files.extend(root / relative for relative in BUILD_FILES)
    return sorted(files)


def sync(root, target, dry_run=False):
    if subprocess.check_output(['git', 'status', '--porcelain'], cwd=target, text=True):
        raise RuntimeError('iOS build checkout has pending changes; preserve them before syncing.')
    # Validate the entire selection before writing anything. Neither tree may
    # route a selected file outside the two explicitly chosen checkouts.
    pending = []
    for source in source_files(root):
        relative = source.relative_to(root)
        dest = target / relative
        if not source.resolve().is_relative_to(root.resolve()):
            raise RuntimeError(f'Source escapes mobile checkout: {relative}')
        if not dest.resolve().is_relative_to(target.resolve()):
            raise RuntimeError(f'Destination escapes build checkout: {relative}')
        content = source.read_bytes()
        if dest.exists() and dest.read_bytes() == content:
            continue
        pending.append((dest, content))
    if not dry_run:
        for dest, content in pending:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
    return [str(dest.relative_to(target)) for dest, _ in pending]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=pathlib.Path, default=pathlib.Path('/home/example/tiller-ios-build.PsoVT1'))
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    changed = sync(pathlib.Path(__file__).resolve().parents[1], args.target, args.dry_run)
    print(('Would update files:' if args.dry_run else 'Updated files:'), len(changed))
    for name in changed:
        print('  ' + name)


if __name__ == '__main__':
    main()
