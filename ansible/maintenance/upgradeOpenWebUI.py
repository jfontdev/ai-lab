#!/usr/bin/env python3
"""Migrate the reference OpenWebUI instance on a verified clone, retaining 0.8.12 intact."""

import argparse
import ipaddress
import json
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

NAME = 'open-webui'
PREVIOUS = 'open-webui-pre-0143'
VOLUME = 'open-webui-v0.14.3'
OLD = 'sha256:b8095f79a6a8ffad8f830bdacc9b5b0aef805689b31bca0b065cc2424d3cfaeb'
IMAGE = 'ghcr.io/open-webui/open-webui@sha256:49abb55aed2a250949a39c37078a997b8ab3df6a4dee1affc3e52f706349d076'
CA = '/usr/local/share/ca-certificates/ai-lab-gateway.crt'
DATA = '/app/backend/data'

# Run inside the pinned image. Only the clone is writable, even during verification.
COPY = """
set -eu
test -z "$(ls -A /target)"
cp -a /source/. /target/
cd /source
find . -type f -exec sha256sum {} + > /tmp/manifest
cd /target
sha256sum --check --quiet /tmp/manifest
test ! -e .webui_secret_key && test ! -L .webui_secret_key || exit 1
umask 077
cat > .webui_secret_key
test -s .webui_secret_key
"""
CHECK = """
import sqlite3, json
db = sqlite3.connect('file:/app/backend/data/webui.db?mode=ro', uri=True)
if db.execute('pragma quick_check').fetchall() != [('ok',)]:
    raise RuntimeError('SQLite integrity check failed')
print(json.dumps({table: db.execute('select count(*) from '+table).fetchone()[0]
                  for table in ('user', 'auth', 'chat')}))
"""


def docker(*args, data=None):
    """Keep command output private, especially for inspection and key transfer."""
    return subprocess.run(['docker', *args], input=data, stdout=subprocess.PIPE, check=True).stdout


def wait_ready(version):
    """Require the local health endpoint and the expected application version."""
    client = build_opener(ProxyHandler({}))
    for _ in range(90):
        try:
            with client.open('http://127.0.0.1:8080/health', timeout=3) as response:
                if not json.load(response)['status']:
                    raise ValueError('Not ready')
            with client.open('http://127.0.0.1:8080/api/version', timeout=3) as response:
                if json.load(response)['version'] == version:
                    return
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(2)
    raise RuntimeError(f'OpenWebUI {version} did not become ready')


def snapshot():
    """Check SQLite on the detached copy before the first migration."""
    return json.loads(docker('run', '--rm', '--network', 'none', '-v', f'{VOLUME}:{DATA}',
                             '--entrypoint', 'python', IMAGE, '-c', CHECK))


def migrate(ip, rehearsal):
    old = json.loads(docker('inspect', NAME))[0]
    env = dict(item.split('=', 1) for item in old['Config']['Env'])
    mounts = old['Mounts']
    if (old['Image'] != OLD or not old['State']['Running'] or len(mounts) != 1
            or mounts[0].get('Name') != NAME or mounts[0]['Destination'] != DATA
            or old['HostConfig']['NetworkMode'] != 'host' or env.get('PORT') != '8080'
            or env.get('OLLAMA_BASE_URL') != 'http://127.0.0.1:11434'):
        raise RuntimeError('Unexpected source deployment')
    if PREVIOUS in docker('ps', '-a', '--format', '{{.Names}}').decode().splitlines():
        raise RuntimeError('Rollback container already exists')
    if VOLUME in docker('volume', 'ls', '-q').decode().splitlines():
        raise RuntimeError('Target volume already exists. Review the previous attempt.')
    docker('image', 'inspect', IMAGE)
    wait_ready('0.8.12')

    # The source can be configured by environment or by an unmounted bootstrap file.
    key = env.get('WEBUI_SECRET_KEY', '').encode() or docker('exec', NAME, 'cat', '/app/backend/.webui_secret_key')
    if not key.strip():
        raise RuntimeError('Missing signing key')
    ca = docker('cp', f'{NAME}:{CA}', '-')
    docker('volume', 'create', VOLUME)
    renamed = created = False
    try:
        docker('stop', '-t', '60', NAME)
        docker('run', '--rm', '-i', '--network', 'none', '-v', f'{NAME}:/source:ro',
               '-v', f'{VOLUME}:/target', '--entrypoint', 'sh', IMAGE, '-c', COPY, data=key)
        before = snapshot()
        print('Copy verified by SHA-256 and SQLite quick_check.', flush=True)

        docker('rename', NAME, PREVIOUS)
        renamed = True
        docker('create', '--name', NAME, '--network', 'host', '--restart', 'unless-stopped',
               '-v', f'{VOLUME}:{DATA}', '-e', f'WEBUI_SECRET_KEY_FILE={DATA}/.webui_secret_key',
               '-e', 'OLLAMA_BASE_URL=' + env['OLLAMA_BASE_URL'], '-e', 'PORT=8080',
               '-e', f'CORS_ALLOW_ORIGIN=http://{ip}:8080;http://localhost:8080;http://127.0.0.1:8080;http://127.0.0.1:18080;http://localhost:18080',
               '-e', 'WEBUI_AUTH=True', '-e', 'ENABLE_SIGNUP=False',
               '-e', 'OFFLINE_MODE=' + env.get('OFFLINE_MODE', 'false'),
               '-e', 'HF_HUB_OFFLINE=' + env.get('HF_HUB_OFFLINE', '0'),
               IMAGE, 'bash', '-ec', 'update-ca-certificates && exec bash start.sh')
        created = True
        docker('cp', '-', f'{NAME}:/usr/local/share/ca-certificates/', data=ca)
        docker('start', NAME)
        wait_ready('0.14.3')
        # Reject changes to the authentication boundary before accepting the migration.
        with build_opener(ProxyHandler({})).open('http://127.0.0.1:8080/api/config', timeout=5) as response:
            features = json.load(response)['features']
            if features.get('auth') is not True or features.get('enable_signup') is not False:
                raise RuntimeError('Unexpected public authentication policy')

        after = json.loads(docker('exec', NAME, 'python', '-c', CHECK))
        if before != after:
            raise RuntimeError('Account or chat count changed')

        # The VM has no persistent gateway connection until its synthetic smoke test.
        probe = Path(__file__).with_name('checkOpenWebUI.py').read_bytes()
        result = subprocess.run(['docker', 'exec', '-i', NAME, 'python', '-', '--ip', ip], input=probe)
        if result.returncode and not (rehearsal and result.returncode == 2):
            raise RuntimeError('Gateway preflight failed')
        print('OpenWebUI 0.14.3 ready. SQLite integrity and row counts verified.')
    except BaseException:
        if created:
            docker('stop', NAME)
            docker('rename', NAME, 'open-webui-failed-0143')
        if renamed:
            docker('rename', PREVIOUS, NAME)
        docker('start', NAME)
        wait_ready('0.8.12')
        print('Restored the original 0.8.12 container and volume.', file=sys.stderr)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ip', required=True, type=ipaddress.IPv4Address)
    parser.add_argument('--confirm-window', required=True, action='store_true')
    args = parser.parse_args()
    migrate(str(args.ip), Path('/etc/hostname').read_text().strip() == 'ai-lab-44-vm')
