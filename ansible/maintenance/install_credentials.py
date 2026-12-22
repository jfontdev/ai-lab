#!/usr/bin/env python3
"""Install the verified runtime credential bundle without copying the CA key."""

import argparse
import ipaddress
import json
import os
import re
import stat
import subprocess
import tempfile
from pathlib import Path


FILES = {
    'backend-api-key': ('credentials/backend-api-key', 0o600),
    'backend.key': ('tls/backend.key', 0o600),
    'backend.crt': ('tls/backend.crt', 0o644),
    'ca.crt': ('tls/ca.crt', 0o644),
}


def run(*args, cwd=None):
    result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode:
        raise RuntimeError(f'{args[0]} credential verification failed')
    return result.stdout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--ip', type=ipaddress.IPv4Address)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Root is required to install systemd credentials')

    os.umask(0o077)
    ip = args.ip or ipaddress.IPv4Address(json.loads(run('ip', '-j', '-4', 'route', 'get', '192.0.2.1'))[0]['prefsrc'])
    target = Path('/etc/ai-lab')
    target.mkdir(mode=0o755, exist_ok=True)
    info = target.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise RuntimeError('Invalid ownership or permissions of /etc/ai-lab')
    for subdir in ('credentials', 'tls'):
        path = target / subdir
        path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise RuntimeError(f'Invalid protected directory: {subdir}')

    # Verify a root-owned staged copy before publishing any runtime file.
    with tempfile.TemporaryDirectory(prefix='credentials-', dir=target) as temp:
        directory = Path(temp)
        for name in FILES:
            descriptor = os.open(args.source / name, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, 'rb') as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise RuntimeError('Credential source is not a regular file')
                (directory / name).write_bytes(stream.read())

        token = (directory / 'backend-api-key').read_text().strip()
        if not re.fullmatch(r'[A-Za-z0-9._~-]{32,256}', token):
            raise RuntimeError('Invalid backend token format')
        run('openssl', 'verify', '-purpose', 'sslserver', '-CAfile', 'ca.crt', '-verify_ip', str(ip),
            'backend.crt', cwd=directory)
        cert_key = run('openssl', 'x509', '-in', 'backend.crt', '-pubkey', '-noout', cwd=directory)
        private_key = run('openssl', 'pkey', '-in', 'backend.key', '-passin', 'pass:', '-pubout', cwd=directory)
        if cert_key != private_key:
            raise RuntimeError('TLS key and certificate do not match')

        # Never replace different existing credentials during an initial deployment.
        for name, (relative, _) in FILES.items():
            destination = target / relative
            if destination.exists() or destination.is_symlink():
                info = destination.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or destination.read_bytes() != (directory / name).read_bytes():
                    raise RuntimeError(f'Different or unsafe existing credential: {relative}')
        for name, (relative, mode) in FILES.items():
            destination = target / relative
            staged = directory / name
            staged.chmod(mode)
            os.replace(staged, destination)

    print('Verified backend runtime credentials installed; CA private key remains in the source bundle.')


if __name__ == '__main__':
    main()
