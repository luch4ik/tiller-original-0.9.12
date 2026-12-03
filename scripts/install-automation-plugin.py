#!/usr/bin/env python3
"""Install this release's automation tool into one workspace; does not restart services."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import tempfile
import yaml


def install(source: Path, home: Path, state: Path, url: str | None, unix_socket: str | None):
    config_file = home / 'config.yaml'
    owner = config_file.stat()
    config = yaml.safe_load(config_file.read_text()) or {}
    api = config.setdefault('platform_toolsets', {}).setdefault('api_server', list(config.get('toolsets') or ['hermes-api-server']))
    if 'tiller_automations' not in api:
        api.append('tiller_automations')
    if isinstance(config.get('toolsets'), list) and 'tiller_automations' not in config['toolsets']:
        config['toolsets'].append('tiller_automations')
    plugins = config.setdefault('plugins', {}).setdefault('enabled', [])
    if 'tiller-automations' not in plugins:
        plugins.append('tiller-automations')
    key_file = state / 'automation-tool.key'
    if not key_file.exists():
        parent = state.stat()
        fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as handle:
            handle.write(secrets.token_hex(32)); handle.flush(); os.fsync(handle.fileno())
        os.chown(key_file, parent.st_uid, parent.st_gid)
    key = key_file.read_text().strip()
    if len(key) < 32:
        raise ValueError('Invalid existing automation credential')
    # Re-running an install immediately must preserve another backup, not fail
    # because two attempts happened during the same second.
    backup = Path(tempfile.mkdtemp(prefix='automation-install-backup-', dir=home))
    shutil.copy2(config_file, backup / 'config.yaml')
    scoped = home / 'tiller-automations.json'
    if scoped.exists():
        shutil.copy2(scoped, backup / scoped.name)
    destination = home / 'plugins' / 'tiller-automations'
    if destination.exists():
        shutil.copytree(destination, backup / 'plugin')
    destination.mkdir(parents=True, exist_ok=True)
    for name in ['plugin.yaml', '__init__.py']:
        target = destination / name
        shutil.copyfile(source / name, target)
        os.chmod(target, 0o600); os.chown(target, owner.st_uid, owner.st_gid)
    os.chown(destination.parent, owner.st_uid, owner.st_gid)
    os.chown(destination, owner.st_uid, owner.st_gid)
    def write(file, value):
        temporary = file.with_name(file.name + '.next')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as handle:
            handle.write(value); handle.flush(); os.fsync(handle.fileno())
        os.chown(temporary, owner.st_uid, owner.st_gid)
        os.replace(temporary, file)
    write(scoped, json.dumps({'key': key, **({'socket': unix_socket} if unix_socket else {'url': url})}) + '\n')
    write(config_file, yaml.safe_dump(config, sort_keys=False, allow_unicode=True))
    print('Installed scoped automation plugin for ' + str(home) + '; restart its idle gateway to activate. Backup: ' + str(backup))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    endpoint = parser.add_mutually_exclusive_group(required=True)
    endpoint.add_argument('--url'); endpoint.add_argument('--socket')
    args = parser.parse_args()
    install(args.source, args.home, args.state, args.url, args.socket)
