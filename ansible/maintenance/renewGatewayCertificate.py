#!/usr/bin/env python3
"""Issue a new gateway leaf using the existing CA, preserving client trust and token."""

import argparse
import ipaddress
import os
import re
import secrets
import shutil
from pathlib import Path

from create_credentials import openssl, write_private


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ca-bundle', required=True, type=Path)
    parser.add_argument('--ip', required=True, type=ipaddress.IPv4Address)
    parser.add_argument('--dns', default='ai-lab')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,252}', args.dns):
        parser.error('Invalid DNS name')

    os.umask(0o077)
    source = args.ca_bundle.resolve()
    output = args.output.resolve()
    output.mkdir(mode=0o700, exist_ok=False)

    # The encrypted CA key and passphrase stay in the original protected bundle.
    shutil.copyfile(source / 'ca.crt', output / 'ca.crt')
    openssl(output, 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', 'backend.key')
    openssl(output, 'req', '-new', '-key', 'backend.key', '-subj', f'/CN={args.dns}', '-out', 'backend.csr')
    write_private(output / 'leaf.ext',
                  'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n'
                  f'extendedKeyUsage=serverAuth\nsubjectAltName=IP:{args.ip},DNS:{args.dns}\n')
    # Use an independently random serial, so renewing does not modify the CA bundle.
    openssl(output, 'x509', '-req', '-in', 'backend.csr', '-CA', 'ca.crt', '-CAkey', str(source / 'ca.key'),
            '-passin', f'file:{source / "ca-passphrase"}', '-set_serial', '0x' + secrets.token_hex(16),
            '-sha256', '-days', '365', '-extfile', 'leaf.ext', '-out', 'backend.crt')
    openssl(output, 'verify', '-purpose', 'sslserver', '-CAfile', 'ca.crt', '-verify_ip', str(args.ip), 'backend.crt')
    print(f'New leaf certificate verified for {args.ip}; existing CA and token preserved.')


if __name__ == '__main__':
    main()
