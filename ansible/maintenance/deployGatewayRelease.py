#!/usr/bin/env python3
"""Deploy the reviewed gateway from a detached release, preserving the existing CA, token and data."""

import argparse
import ipaddress
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import ssl

from gatewayRelease import previous_entrypoint
from backup import OPENWEBUI_VOLUME, BACKUP_ROOT, data_source, docker_inspect, run

GUIDES = 'ai_lab_rag_guides'
TLS = Path('/etc/ai-lab/tls')
UNIT = Path('/etc/systemd/system/ai-backend.service')
TOKEN = Path('/etc/ai-lab/credentials/backend-api-key')


def current_ip():
    route = json.loads(run(['ip', '-j', '-4', 'route', 'get', '192.0.2.1']).stdout)[0]
    return str(ipaddress.IPv4Address(route['prefsrc']))


def residents():
    with urlopen('http://127.0.0.1:11434/api/ps', timeout=5) as response:
        return json.load(response)['models']


def check_runtime(args, release):
    if run(['git', '-c', f'safe.directory={release}', '-C', str(release), 'rev-parse', 'HEAD']).stdout.decode().strip() != args.commit:
        raise RuntimeError('Release does not match the reviewed commit')
    if run(['git', '-c', f'safe.directory={release}', '-C', str(release), 'symbolic-ref', '-q', 'HEAD'], check=False).returncode == 0:
        raise RuntimeError('Use a detached release worktree')
    run(['git', '-c', f'safe.directory={release}', '-C', str(release), 'diff', '--quiet', 'HEAD'])
    if current_ip() != args.ip or residents():
        raise RuntimeError('LAN address changed or another model is resident')

    for service in ('docker', 'ollama'):
        run(['systemctl', 'is-active', '--quiet', service])
    run(['nft', 'list', 'table', 'inet', 'ai_lab_lan'])
    active = docker_inspect('qdrant')
    ui = docker_inspect('open-webui')
    if not active['State']['Running'] or not ui['State']['Running'] or docker_inspect('qdrant-pre-rebind')['State']['Running']:
        raise RuntimeError('Unexpected data-service state')
    if active['HostConfig']['PortBindings'] != {'6333/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '6333'}]}:
        raise RuntimeError('Qdrant is not published exclusively on loopback')
    qdrant = data_source(active, '/qdrant/storage', 'bind')
    webui = data_source(ui, '/app/backend/data', 'volume', OPENWEBUI_VOLUME)
    if qdrant != Path('/home/jordi/ai-stack/qdrant_storage'):
        raise RuntimeError('Unexpected Qdrant storage bind')
    data_bytes = sum(int(run(['du', '-sb', str(path)]).stdout.split()[0]) for path in (qdrant, webui))
    images = sum(json.loads(run(['docker', 'image', 'inspect', item['Image']]).stdout)[0]['Size'] for item in (active, ui))
    if shutil.disk_usage('/var/backups').free < 2 * data_bytes + images + 10 * 1024**3:
        raise RuntimeError('Insufficient free space for verified backup')

    # Confirm the existing rollback unit and release are present before stopping services.
    old_unit = UNIT.read_text()
    entry = previous_entrypoint(old_unit)
    bindings = run(['systemctl', 'show', 'ai-backend', '-p', 'BindReadOnlyPaths', '--value']).stdout.decode()
    mount = entry.parent if entry.parent.name == 'dist' else entry
    if f'{mount}:' not in bindings or release in entry.parents:
        raise RuntimeError('Active release differs from the rollback unit or matches the target')
    return old_unit


def stage_leaf(source, stage, ip):
    # Copy only regular leaf files into root-owned staging. Keep the current CA and token.
    for name in ('backend.crt', 'backend.key', 'ca.crt'):
        with os.fdopen(os.open(source / name, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise RuntimeError('Leaf bundle contains an unsafe file')
            (stage / name).write_bytes(stream.read())
    if (stage / 'ca.crt').read_bytes() != (TLS / 'ca.crt').read_bytes():
        raise RuntimeError('Renewed leaf does not use the installed CA')
    run(['openssl', 'verify', '-purpose', 'sslserver', '-CAfile', str(TLS / 'ca.crt'), '-verify_ip', ip, str(stage / 'backend.crt')])
    public = run(['openssl', 'x509', '-in', str(stage / 'backend.crt'), '-pubkey', '-noout']).stdout
    private = run(['openssl', 'pkey', '-in', str(stage / 'backend.key'), '-passin', 'pass:', '-pubout']).stdout
    if public != private:
        raise RuntimeError('Renewed key and certificate do not match')


def check_guides():
    """Require a published v2 library before interrupting services."""
    with urlopen('http://127.0.0.1:6333/aliases', timeout=5) as response:
        aliases = json.load(response)['result']['aliases']

    targets = [item['collection_name'] for item in aliases if item['alias_name'] == GUIDES]
    if len(targets) != 1 or not re.fullmatch(GUIDES + r'_v2_[a-f0-9]{64}_[a-f0-9]{64}', targets[0]):
        raise RuntimeError('Publish the v2 AI Lab guides before enabling RAG')


def verify_api(ip, guides=False):
    base = f'https://{ip}:3000'
    context = ssl.create_default_context(cafile=str(TLS / 'ca.crt'))
    with urlopen(base + '/health', context=context, timeout=5) as response:
        if json.load(response)['status'] != 'ok':
            raise RuntimeError('Gateway health verification failed')
    try:
        with urlopen(base + '/v1/models', context=context, timeout=5):
            raise RuntimeError('Unauthenticated model inventory was accepted')
    except HTTPError as error:
        if error.code != 401:
            raise
    authenticated = Request(base + '/v1/models', headers={'Authorization': 'Bearer ' + TOKEN.read_text().strip()})
    with urlopen(authenticated, context=context, timeout=10) as response:
        models = {model['id'] for model in json.load(response)['data']}
        if guides and 'rag-fast' not in models:
            raise RuntimeError('RAG profile missing after activation')
        if 'gemma4:e2b' not in models:
            raise RuntimeError('Validated E2B model is missing from inventory')
    print('HTTPS, Bearer authentication and model inventory verified.', flush=True)


def memory_state():
    fields = dict(re.findall(r'^(\w+):\s+(\d+)\s+kB', Path('/proc/meminfo').read_text(), re.M))
    temperatures = [int((path.parent / 'temp1_input').read_text()) for path in Path('/sys/class/hwmon').glob('hwmon*/name')
                    if path.read_text().strip() == 'spd5118']
    return (int(fields['MemAvailable']) * 1024,
            (int(fields['SwapTotal']) - int(fields['SwapFree'])) * 1024,
            max(temperatures, default=0))


def gpu_smoke(ip):
    if residents():
        raise RuntimeError('GPU smoke deferred because a model is already resident')
    initial_ram, initial_swap, temperature = memory_state()
    if initial_ram < 4 * 1024**3 or temperature >= 50000:
        raise RuntimeError(f'RAM={initial_ram} B (min {4*1024**3}), DIMM={temperature} m°C (limit 50000)')

    # Keep both the token and request body out of process arguments and output.
    with tempfile.TemporaryDirectory(prefix='gateway-smoke-') as name:
        directory = Path(name)
        header = directory / 'header'
        payload = directory / 'payload'
        output = directory / 'response'
        header.write_text('Authorization: Bearer ' + TOKEN.read_text().strip() + '\n')
        payload.write_text(json.dumps({
            'model': 'gemma4:e2b', 'messages': [{'role': 'user', 'content': 'Name one primary color.'}],
            'max_completion_tokens': 16, 'temperature': 0, 'seed': 42, 'think': False,
        }))
        command = ['curl', '--silent', '--fail', '--noproxy', '*', '--max-time', '90', '--cacert', str(TLS / 'ca.crt'),
                   '--header', '@' + str(header), '--header', 'Content-Type: application/json',
                   '--data-binary', '@' + str(payload), '--output', str(output), f'https://{ip}:3000/v1/chat/completions']
        process = subprocess.Popen(command)
        try:
            while process.poll() is None:
                available, swap, temperature = memory_state()
                if available < 1024**3 or swap - initial_swap > 256 * 1024**2 or temperature >= 55000:
                    raise RuntimeError(f'RAM={available} B (min {1024**3}), swap increase={swap-initial_swap} B '
                                       f'(max {256*1024**2}), DIMM={temperature} m°C (limit 55000)')
                time.sleep(0.25)
            if process.returncode or not json.loads(output.read_text()).get('choices', [{}])[0].get('message', {}).get('content'):
                raise RuntimeError('Production GPU smoke did not complete successfully')
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)

    remaining = residents()
    if len(remaining) != 1 or remaining[0]['name'] != 'gemma4:e2b' or remaining[0].get('size_vram') != remaining[0].get('size'):
        raise RuntimeError('GPU residency could not be verified')
    print('Bounded production E2B chat completed with full GPU residency.', flush=True)


def rollback_unit(old_unit, ip):
    # The former leaf was issued for a stale DHCP address; retain renewed same-CA credentials.
    restored, count = re.subn(r'^Environment=HOST=\S+$', f'Environment=HOST={ip}', old_unit, flags=re.M)
    if count != 1:
        raise RuntimeError('Unexpected rollback unit host setting')
    run(['systemctl', 'stop', 'ai-backend'])
    with tempfile.NamedTemporaryFile(dir=UNIT.parent, mode='w', delete=False) as stream:
        stream.write(restored)
        target = Path(stream.name)
    target.chmod(0o644)
    os.replace(target, UNIT)
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'start', 'ai-backend'])
    print('Previous backend unit restored using the current LAN address and renewed leaf.', flush=True)


def playbook(release, owner, ip, guides=False):
    env = dict(os.environ, ANSIBLE_CONFIG=str(release / 'ansible/ansible.local.cfg'), ANSIBLE_BECOME_ASK_PASS='False')
    command = ['ansible-playbook', '-i', 'inventory.local.yml', 'playbook.yml', '--tags', 'network,backend',
               '-e', f'ansible_user={owner.pw_name}', '-e', f'app_user={owner.pw_name}', '-e', f'app_home={owner.pw_dir}',
               '-e', f'app_dir={release}', '-e', f'backend_bind_host={ip}', '-e', 'backend_manage_repo=false',
               '-e', 'backend_openwebui_gateway_trust=true']
    if guides:
        command.extend(['-e', f'backend_rag_collection_alias={GUIDES}'])

    for attempt in (1, 2):
        print(f'Ansible convergence {attempt}/2', flush=True)
        subprocess.run(command, cwd=release / 'ansible', env=env, check=True)


def verify_gpu(ip):
    # Activation has already passed HTTPS and authentication checks.
    try:
        gpu_smoke(ip)
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f'Gateway active, GPU verification incomplete: {error}') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--commit')
    parser.add_argument('--ip', required=True, type=lambda value: str(ipaddress.IPv4Address(value)))
    parser.add_argument('--leaf-bundle', type=Path)
    parser.add_argument('--label')
    parser.add_argument('--confirm-window', action='store_true')
    parser.add_argument('--rag-guides', action='store_true', help='Enable the published AI Lab guides')
    parser.add_argument('--verify-only', action='store_true')
    args = parser.parse_args()
    if os.geteuid() != 0 or not args.confirm_window or not os.environ.get('SUDO_USER'):
        parser.error('Run with sudo from the authorized maintenance session')
    if args.verify_only:
        if current_ip() != args.ip or args.commit or args.leaf_bundle or args.label or args.rag_guides:
            parser.error('Verification requires only the current --ip and --confirm-window')
        verify_api(args.ip)
        verify_gpu(args.ip)
        return

    if not all((args.commit, args.label, args.leaf_bundle)):
        parser.error('Deployment requires --commit, --label and --leaf-bundle')
    if not re.fullmatch(r'[0-9a-f]{40}', args.commit) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,80}', args.label):
        parser.error('Invalid commit or backup label')
    os.umask(0o077)
    release = Path(__file__).resolve().parents[2]
    owner = pwd.getpwnam(os.environ['SUDO_USER'])
    old_unit = check_runtime(args, release)
    if args.rag_guides:
        check_guides()

    with tempfile.TemporaryDirectory(prefix='gateway-leaf-', dir=TLS) as path:
        stage = Path(path)
        stage_leaf(args.leaf_bundle, stage, args.ip)
        # The existing backup utility quiesces data containers, verifies archives and restores their state.
        subprocess.run([sys.executable, str(release / 'ansible/maintenance/backup.py'), '--label', args.label, '--confirm-quiesce'], check=True)
        run(['sha256sum', '-c', 'SHA256SUMS'], cwd=BACKUP_ROOT / args.label)
        if UNIT.read_text() != old_unit or residents() or current_ip() != args.ip:
            raise RuntimeError('Host state changed during backup; deployment cancelled before altering credentials')

        # Save both existing leaf files before stopping the unit, in case replacement fails midway.
        for name in ('backend.crt', 'backend.key'):
            shutil.copyfile(TLS / name, stage / ('previous-' + name))
        run(['systemctl', 'stop', 'ai-backend'])
        try:
            for name, mode in (('backend.crt', 0o644), ('backend.key', 0o600)):
                (stage / name).chmod(mode)
                os.replace(stage / name, TLS / name)
        except Exception:
            for name, mode in (('backend.crt', 0o644), ('backend.key', 0o600)):
                previous = stage / ('previous-' + name)
                previous.chmod(mode)
                os.replace(previous, TLS / name)
            run(['systemctl', 'start', 'ai-backend'], check=False)
            raise

        try:
            playbook(release, owner, args.ip, args.rag_guides)
            verify_api(args.ip, args.rag_guides)
        except Exception:
            rollback_unit(old_unit, args.ip)
            raise

    print(f'Gateway deployed at https://{args.ip}:3000/v1; verified backup: {BACKUP_ROOT / args.label}', flush=True)
    # A resource-related smoke failure should not roll back an already healthy gateway.
    verify_gpu(args.ip)


if __name__ == '__main__':
    main()
