#!/usr/bin/env python3
"""Roll back the initial 4.4 deployment while retaining persistent data."""

import argparse
import json
import os
import re
import shutil
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen

from backup import BACKUP_ROOT, run, docker_inspect, wait_for_health


MANAGED_PATHS = (
    '/etc/systemd/system/ai-backend.service',
    '/etc/systemd/system/ollama.service',
    '/etc/systemd/system/ollama.service.d/zz-ai-lab.conf',
    '/etc/systemd/system/ollama-warmup.service',
    '/etc/systemd/system/docker.service.d/ai-lab-firewall.conf',
)


def inspect_optional(name):
    """Return a container only when it exists; preserve other Docker errors."""
    result = run(['docker', 'inspect', '--type', 'container', name], check=False)
    if result.returncode == 0:
        return json.loads(result.stdout)[0]
    if b'No such' in result.stderr:
        return None
    raise RuntimeError('Docker inspection failed during rollback')


def restore_file(root, destination):
    """Restore an individual original configuration file atomically."""
    target = Path(destination)
    source = root / target.relative_to('/')
    if not source.exists() and not source.is_symlink():
        if target.is_file() or target.is_symlink():
            target.unlink()
        return

    target.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix='.rollback-', dir=target.parent)
    os.close(descriptor)
    temporary = Path(temporary)
    try:
        if source.is_symlink():
            temporary.unlink()
            temporary.symlink_to(os.readlink(source))
        else:
            shutil.copy2(source, temporary)
            info = source.stat()
            os.chown(temporary, info.st_uid, info.st_gid)
        os.replace(temporary, target)
    finally:
        if temporary.exists() or temporary.is_symlink():
            temporary.unlink()


def restore_qdrant(original_id, label):
    """Return the preserved container to its original name without removing data."""
    current = inspect_optional('qdrant')
    saved = inspect_optional('qdrant-pre-rebind')
    if current and current['Id'] == original_id:
        if not current['State']['Running']:
            run(['docker', 'start', 'qdrant'])
        return
    if not saved or saved['Id'] != original_id or saved['State']['Running']:
        raise RuntimeError('Original stopped Qdrant container is not available for rollback')

    failed_name = f'qdrant-rolled-back-{label}'
    if inspect_optional(failed_name):
        raise RuntimeError('Rollback destination container name already exists')
    if current:
        if current['State']['Running']:
            run(['docker', 'stop', '--time', '30', 'qdrant'])
        run(['docker', 'rename', 'qdrant', failed_name])
    run(['docker', 'rename', 'qdrant-pre-rebind', 'qdrant'])
    run(['docker', 'start', 'qdrant'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--label', required=True)
    parser.add_argument('--confirm-rollback', action='store_true')
    args = parser.parse_args()
    if os.geteuid() != 0 or not args.confirm_rollback:
        parser.error('Run as root with --confirm-rollback during an approved recovery window')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,80}', args.label):
        parser.error('Invalid backup label')

    os.umask(0o077)
    directory = BACKUP_ROOT / args.label
    run(['sha256sum', '-c', 'SHA256SUMS'], cwd=directory)
    # This procedure targets the initial installation, not an arbitrary previous firewall.
    if (directory / 'ai-lab-table-before.nft').exists():
        raise RuntimeError('Previous AI Lab firewall already existed; review a versioned rollback separately')
    checkout = run(['git', '-c', 'safe.directory=/home/jordi/ai-stack', '-C', '/home/jordi/ai-stack',
                    'rev-parse', 'HEAD']).stdout
    if checkout != (directory / 'backend-checkout-before.txt').read_bytes():
        raise RuntimeError('Original backend checkout has changed; review before rollback')
    original = json.loads((directory / 'qdrant-inspect.json').read_text())
    current = inspect_optional('qdrant')
    saved = inspect_optional('qdrant-pre-rebind')
    if not ((current and current['Id'] == original['Id']) or (saved and saved['Id'] == original['Id'])):
        raise RuntimeError('Cannot identify the original Qdrant container')

    # Avoid interrupting an active model during an ordinary rollback.
    try:
        with urlopen('http://127.0.0.1:11434/api/ps', timeout=3) as response:
            if json.load(response)['models']:
                raise RuntimeError('Ollama still has a resident model; wait for release before rollback')
    except OSError:
        print('Ollama API is unavailable; proceeding with the explicitly approved recovery.')

    with tempfile.TemporaryDirectory(prefix='rollback-config-', dir=directory) as temp:
        root = Path(temp)
        run(['tar', '--numeric-owner', '--acls', '--xattrs', '-xzf', str(directory / 'configuration.tar.gz'), '-C', temp])
        if not (root / 'etc/systemd/system/ai-backend.service').is_file():
            raise RuntimeError('Original backend unit not found in backup')
        restore_qdrant(original['Id'], args.label)
        wait_for_health('qdrant')
        run(['systemctl', 'stop', 'ai-backend.service'])

        for destination in MANAGED_PATHS:
            restore_file(root, destination)
        # Unlink only the newly introduced service/rules, after dependencies are restored.
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'disable', '--now', 'ai-lab-firewall.service'], check=False)
        if run(['nft', 'list', 'table', 'inet', 'ai_lab_lan'], check=False).returncode == 0:
            run(['nft', 'delete', 'table', 'inet', 'ai_lab_lan'])
        for destination in ('/etc/systemd/system/ai-lab-firewall.service', '/etc/ai-lab/lan.nft'):
            restore_file(root, destination)
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'restart', 'ollama.service'])
        run(['systemctl', 'start', 'ai-backend.service'])
        states = json.loads((directory / 'unit-states.json').read_text())
        for unit in ('ai-backend.service', 'ollama.service', 'ollama-warmup.service'):
            state = states[unit]
            if 'UnitFileState=enabled\n' in state:
                run(['systemctl', 'enable', unit])
            elif 'UnitFileState=disabled\n' in state:
                run(['systemctl', 'disable', unit])

    for url in ('http://127.0.0.1:11434/api/version', 'http://127.0.0.1:3000/health',
                'http://127.0.0.1:6333/readyz', 'http://127.0.0.1:8080/health'):
        for attempt in range(30):
            try:
                with urlopen(url, timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                pass
            if attempt == 29:
                raise RuntimeError('A previously available endpoint did not recover')
            time.sleep(2)
    print('Initial deployment rollback completed; existing data volumes retained.')


if __name__ == '__main__':
    main()
