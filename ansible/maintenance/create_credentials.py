#!/usr/bin/env python3
"""Create a private deployment credential bundle without touching host services."""

import argparse
import ipaddress
import os
import re
import secrets
import subprocess
from pathlib import Path


def openssl(directory, *args):
    """Run OpenSSL inside the private output directory without exposing secrets."""
    subprocess.run(['openssl', *args], cwd=directory, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def write_private(path, content):
    """Create a new private file, rejecting existing paths."""
    with path.open('x', encoding='utf-8') as stream:
        stream.write(content)
    path.chmod(0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ip', required=True, type=ipaddress.IPv4Address)
    parser.add_argument('--dns', default='ai-lab')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()

    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,252}', args.dns):
        parser.error('Invalid DNS name')

    os.umask(0o077)
    directory = args.output.resolve()
    directory.mkdir(mode=0o700, parents=False, exist_ok=False)

    # Keep the CA key encrypted and its recovery passphrase separate from runtime files.
    write_private(directory / 'ca-passphrase', secrets.token_urlsafe(48) + '\n')
    openssl(directory, 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072',
            '-aes-256-cbc', '-pass', 'file:ca-passphrase', '-out', 'ca.key')
    openssl(directory, 'req', '-new', '-x509', '-key', 'ca.key', '-passin', 'file:ca-passphrase',
            '-sha256', '-days', '1825', '-subj', '/CN=AI Lab Local CA',
            '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
            '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', 'ca.crt')

    openssl(directory, 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072',
            '-out', 'backend.key')
    openssl(directory, 'req', '-new', '-key', 'backend.key', '-subj', f'/CN={args.dns}',
            '-out', 'backend.csr')
    write_private(directory / 'leaf.ext',
                  f'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n'
                  f'extendedKeyUsage=serverAuth\nsubjectAltName=IP:{args.ip},DNS:{args.dns}\n')
    openssl(directory, 'x509', '-req', '-in', 'backend.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
            '-passin', 'file:ca-passphrase', '-CAcreateserial', '-sha256', '-days', '365',
            '-extfile', 'leaf.ext', '-out', 'backend.crt')

    # Verify both the chain and the address that the Ansible service will bind.
    openssl(directory, 'verify', '-purpose', 'sslserver', '-CAfile', 'ca.crt',
            '-verify_ip', str(args.ip), 'backend.crt')

    token = secrets.token_hex(32)
    write_private(directory / 'backend-api-key', token + '\n')
    write_private(directory / 'client-auth-header', 'Authorization: Bearer ' + token + '\n')
    print(f'Credential bundle created and verified in {directory}')
    subprocess.run(['openssl', 'x509', '-in', str(directory / 'ca.crt'), '-noout', '-sha256',
                    '-fingerprint'], check=True)


if __name__ == '__main__':
    main()
