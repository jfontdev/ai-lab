#!/usr/bin/env python3
"""Read-only privileged deployment checks for the reference GEEKOM host."""

import argparse
import ipaddress
import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path
from urllib.request import urlopen

from backup import OPENWEBUI_VOLUME, data_source, docker_inspect, run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--credentials', type=Path, required=True)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Root is required to validate nftables without applying rules')

    route = json.loads(run(['ip', '-j', '-4', 'route', 'get', '192.0.2.1']).stdout)[0]
    interface, address = route['dev'], route['prefsrc']
    if not re.fullmatch(r'[A-Za-z0-9._:-]+', interface):
        raise RuntimeError('Unexpected LAN interface')
    addresses = json.loads(run(['ip', '-j', '-4', 'addr', 'show', 'dev', interface]).stdout)[0]['addr_info']
    prefix = next(item['prefixlen'] for item in addresses if item['local'] == address)
    network = ipaddress.ip_network(f'{address}/{prefix}', strict=False)

    # Verify the exact firewall template on this kernel in check mode only.
    from jinja2 import Environment, StrictUndefined
    template = Path(__file__).resolve().parents[1] / 'roles/network/templates/lan.nft.j2'
    rendered = Environment(undefined=StrictUndefined, keep_trailing_newline=True).from_string(template.read_text()).render(
        ai_lab_lan_interface=interface, ai_lab_lan_cidr=str(network), backend_port=3000,
        openwebui_port=8080, qdrant_port=6333,
    )
    with tempfile.TemporaryDirectory(prefix='ai-lab-preflight-') as name:
        rule_file = Path(name) / 'lan.nft'
        rule_file.write_text(rendered)
        run(['nft', '-c', '-f', str(rule_file)])

    tables = json.loads(run(['nft', '-j', 'list', 'tables']).stdout)['nftables']
    if any(item.get('table', {}).get('name') == 'ai_lab_lan' for item in tables):
        raise RuntimeError('An AI Lab firewall table already exists; review before initial deployment')
    print(f'Firewall check passed for {interface}, subnet {network}; existing tables preserved')

    for unit in ('docker', 'ollama', 'ai-backend'):
        run(['systemctl', 'is-active', '--quiet', unit])
    ui = docker_inspect('open-webui')
    qdrant = docker_inspect('qdrant')
    ui_path = data_source(ui, '/app/backend/data', 'volume', OPENWEBUI_VOLUME)
    qdrant_path = data_source(qdrant, '/qdrant/storage', 'bind')
    if qdrant_path != Path('/home/jordi/ai-stack/qdrant_storage'):
        raise RuntimeError('Unexpected Qdrant data path')
    if not ui['State']['Running'] or not qdrant['State']['Running']:
        raise RuntimeError('Data services are not running')
    if qdrant['HostConfig']['PortBindings'] != {'6333/tcp': [{'HostIp': '', 'HostPort': '6333'}]}:
        raise RuntimeError('Unexpected baseline Qdrant port publication')

    with urlopen('http://127.0.0.1:11434/api/ps', timeout=5) as response:
        if json.load(response)['models']:
            raise RuntimeError('Wait until no model is resident before the maintenance window')
    with urlopen('http://127.0.0.1:8080/api/config', timeout=5) as response:
        features = json.load(response)['features']
        if not features['auth'] or features['enable_signup']:
            raise RuntimeError('OpenWebUI authentication policy does not match the reviewed setup')
    for url in ('http://127.0.0.1:3000/health', 'http://127.0.0.1:6333/readyz'):
        with urlopen(url, timeout=5) as response:
            if response.status != 200:
                raise RuntimeError('Baseline health check failed')

    # Allow for two data copies plus image exports and runtime downloads.
    usage = sum(int(run(['du', '-sb', str(path)]).stdout.split()[0]) for path in (ui_path, qdrant_path))
    image_sizes = sum(json.loads(run(['docker', 'image', 'inspect', item['Image']]).stdout)[0]['Size']
                      for item in (ui, qdrant))
    needed = 2 * usage + image_sizes + 10 * 1024**3
    available = shutil.disk_usage('/var/backups').free
    if available < needed:
        raise RuntimeError('Insufficient disk space for backup, verification and runtime')
    print(f'Backup capacity check passed ({available // 1024**3} GiB available)')

    credentials = args.credentials.resolve()
    if credentials.stat().st_mode & 0o077:
        raise RuntimeError('Credential directory must be private')
    for name in ('backend.key', 'backend-api-key'):
        info = (credentials / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise RuntimeError('Private credential has unsafe access permissions')
    run(['openssl', 'verify', '-purpose', 'sslserver', '-CAfile', str(credentials / 'ca.crt'),
         '-verify_ip', address, str(credentials / 'backend.crt')])
    cert_key = run(['openssl', 'x509', '-in', str(credentials / 'backend.crt'), '-pubkey', '-noout']).stdout
    private_key = run(['openssl', 'pkey', '-in', str(credentials / 'backend.key'), '-passin', 'pass:', '-pubout']).stdout
    if cert_key != private_key:
        raise RuntimeError('Backend certificate and private key do not match')
    token = (credentials / 'backend-api-key').read_text().strip()
    if not re.fullmatch(r'[A-Za-z0-9._~-]{32,256}', token):
        raise RuntimeError('Backend token format invalid')
    print(f'Certificate and token verified for backend HTTPS at {address}:3000')
    print('Preflight passed; no production settings were applied.')


if __name__ == '__main__':
    main()
