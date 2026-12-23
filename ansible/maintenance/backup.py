#!/usr/bin/env python3
"""Create and verify a private, quiescent AI Lab deployment backup."""

import argparse
from contextlib import closing
import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen


BACKUP_ROOT = Path('/var/backups/ai-lab')
OPENWEBUI_VOLUME = 'open-webui-v0.14.3'
CONTAINERS = ('open-webui', 'qdrant')
UNITS = ('ai-backend.service', 'ollama.service', 'ollama-warmup.service',
         'docker.service', 'ai-lab-firewall.service')


def run(command, *, cwd=None, check=True):
    """Capture command output without printing potentially sensitive metadata."""
    result = subprocess.run(command, cwd=cwd, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    if check and result.returncode:
        raise RuntimeError(f'{command[0]} failed with status {result.returncode}')
    return result


def write_file(path, data):
    """Write a new file under the private backup directory."""
    with path.open('xb') as stream:
        stream.write(data)
    path.chmod(0o600)


def docker_inspect(name):
    """Return the container metadata used for data and restart checks."""
    return json.loads(run(['docker', 'inspect', name]).stdout)[0]


def data_source(container, destination, kind, expected_name=None):
    """Validate the precise persistent mount rather than guessing a path."""
    matches = [item for item in container['Mounts'] if item['Destination'] == destination]
    if len(matches) != 1:
        raise RuntimeError(f'Unexpected mount count for {destination}')

    mount = matches[0]
    if mount['Type'] != kind or not mount['RW']:
        raise RuntimeError(f'Unexpected mount type or access for {destination}')
    if expected_name and mount.get('Name') != expected_name:
        raise RuntimeError(f'Unexpected volume name for {destination}')

    source = Path(mount['Source'])
    if not source.is_absolute() or not source.is_dir():
        raise RuntimeError(f'Missing source directory for {destination}')
    return source


def create_archive(source, target):
    """Archive contents with numeric owners, ACLs and extended attributes."""
    run(['tar', '--numeric-owner', '--acls', '--xattrs', '-C', str(source),
         '-czf', str(target), '.'])
    target.chmod(0o600)


def verify_archive(archive, *, sqlite_db=False):
    """Read the complete archive and test a restored OpenWebUI SQLite database."""
    run(['tar', '-tzf', str(archive)])
    if not sqlite_db:
        return

    with tempfile.TemporaryDirectory(prefix='verify-', dir=archive.parent) as temp:
        run(['tar', '--numeric-owner', '-xzf', str(archive), '-C', temp])
        database = Path(temp, 'webui.db')
        if not database.is_file():
            raise RuntimeError('OpenWebUI backup has no webui.db')

        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as connection:
            if connection.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
                raise RuntimeError('Restored OpenWebUI SQLite quick_check failed')


def checksum(path):
    """Hash large backup artifacts incrementally."""
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def record_configuration(directory):
    """Capture original units, drop-ins and firewall state privately."""
    paths = {Path('/etc/ai-lab'), Path('/etc/systemd/system/docker.service.d'),
             Path('/etc/nftables.conf'), Path('/etc/ufw')}
    states = {}
    for unit in UNITS:
        properties = run(['systemctl', 'show', unit, '-p', 'FragmentPath', '-p', 'DropInPaths',
                          '-p', 'UnitFileState', '-p', 'ActiveState'], check=False)
        states[unit] = properties.stdout.decode('utf-8', errors='replace')
        for line in states[unit].splitlines():
            key, _, value = line.partition('=')
            if key in ('FragmentPath', 'DropInPaths'):
                paths.update(Path(item) for item in value.split() if item.startswith('/'))

    write_file(directory / 'unit-states.json', json.dumps(states, indent=2).encode())
    members = [str(path.relative_to('/')) for path in sorted(paths) if path.exists() or path.is_symlink()]
    # Tar all existing configuration paths, without following symbolic links.
    run(['tar', '--numeric-owner', '--acls', '--xattrs', '-C', '/', '-czf',
         str(directory / 'configuration.tar.gz'), '--', *members])
    (directory / 'configuration.tar.gz').chmod(0o600)

    rules = run(['nft', 'list', 'ruleset'], check=False)
    if rules.returncode:
        raise RuntimeError('Cannot read effective nftables ruleset')
    write_file(directory / 'nftables-before.nft', rules.stdout)
    table = run(['nft', 'list', 'table', 'inet', 'ai_lab_lan'], check=False)
    if table.returncode == 0:
        write_file(directory / 'ai-lab-table-before.nft', table.stdout)
    # Keep the original checkout record for the legacy 4.4 restore procedure.
    unit = Path('/etc/systemd/system/ai-backend.service')
    if unit.exists() and '/run/ai-lab-backend/dist' in unit.read_text():
        from gatewayRelease import previous_entrypoint

        entry = previous_entrypoint(unit.read_text())
        release = entry.parents[1]
        commit = run(['git', '-c', f'safe.directory={release}', '-C', str(release), 'rev-parse', 'HEAD'])
        manifest = {'entrypoint': str(entry), 'commit': commit.stdout.decode().strip(), 'sha256': checksum(entry)}
        write_file(directory / 'gateway-release.json', json.dumps(manifest, indent=2).encode())

    checkout = run(['git', '-c', 'safe.directory=/home/jordi/ai-stack', '-C', '/home/jordi/ai-stack', 'rev-parse', 'HEAD'])
    write_file(directory / 'backend-checkout-before.txt', checkout.stdout)


def wait_for_health(container):
    """Ensure originally running data services become healthy again."""
    endpoint = {'qdrant': 'http://127.0.0.1:6333/readyz',
                'open-webui': 'http://127.0.0.1:8080/health'}[container]
    for _ in range(60):
        try:
            with urlopen(endpoint, timeout=2) as response:
                if response.status == 200:
                    return
        except OSError:
            pass
        time.sleep(2)
    raise RuntimeError(f'{container} did not become healthy after backup')


def backup(directory):
    """Capture metadata, quiesce data services, and verify archives after recovery."""
    containers = {name: docker_inspect(name) for name in CONTAINERS}
    sources = {
        'open-webui': data_source(containers['open-webui'], '/app/backend/data', 'volume', OPENWEBUI_VOLUME),
        'qdrant': data_source(containers['qdrant'], '/qdrant/storage', 'bind'),
    }
    if sources['qdrant'] != Path('/home/jordi/ai-stack/qdrant_storage'):
        raise RuntimeError('Qdrant bind does not match the reviewed deployment')

    running = {name: value['State']['Running'] for name, value in containers.items()}
    for name, metadata in containers.items():
        # Inspect JSON can contain credentials. It stays in the root-only backup.
        write_file(directory / f'{name}-inspect.json', json.dumps(metadata, indent=2).encode())
    record_configuration(directory)

    # Export currently used image objects before interrupting services.
    image_ids = sorted({item['Image'] for item in containers.values()})
    run(['docker', 'image', 'save', '-o', str(directory / 'images.tar'), *image_ids])
    (directory / 'images.tar').chmod(0o600)
    run(['tar', '-tf', str(directory / 'images.tar')])

    recovery_failures = []
    try:
        for name in CONTAINERS:
            if running[name]:
                run(['docker', 'stop', '--time', '30', name])
        if any(docker_inspect(name)['State']['Running'] for name in CONTAINERS):
            raise RuntimeError('Containers must be stopped before archiving their data')

        for name, source in sources.items():
            create_archive(source, directory / f'{name}-data.tar.gz')
        if any(docker_inspect(name)['State']['Running'] for name in CONTAINERS):
            raise RuntimeError('A data container restarted during backup')
    finally:
        # Restore the original running state even if archive creation fails.
        for name in reversed(CONTAINERS):
            if running[name]:
                try:
                    run(['docker', 'start', name])
                    wait_for_health(name)
                except RuntimeError as error:
                    recovery_failures.append(str(error))
        if recovery_failures:
            raise RuntimeError('; '.join(recovery_failures))

    verify_archive(directory / 'open-webui-data.tar.gz', sqlite_db=True)
    verify_archive(directory / 'qdrant-data.tar.gz')
    verify_archive(directory / 'configuration.tar.gz')
    manifest = ''.join(f'{checksum(path)}  {path.name}\n' for path in sorted(directory.iterdir())
                       if path.is_file())
    write_file(directory / 'SHA256SUMS', manifest.encode())
    run(['sha256sum', '-c', 'SHA256SUMS'], cwd=directory)
    print(f'Backup verified: {directory} (OpenWebUI SQLite quick_check=ok)')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--label', required=True)
    parser.add_argument('--confirm-quiesce', action='store_true')
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run as root during the approved backup window')
    if not args.confirm_quiesce:
        parser.error('Explicit --confirm-quiesce is required to stop data containers')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,80}', args.label):
        parser.error('Invalid backup label')

    os.umask(0o077)
    BACKUP_ROOT.mkdir(mode=0o700, exist_ok=True)
    info = BACKUP_ROOT.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
        raise RuntimeError('Backup root must be a root-owned private directory')
    directory = BACKUP_ROOT / args.label
    directory.mkdir(mode=0o700, exist_ok=False)
    backup(directory)


if __name__ == '__main__':
    main()
