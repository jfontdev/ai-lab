#!/usr/bin/env python3
"""Inspect active Docker apt sources before apt parses its potentially conflicting cache."""

import argparse
import json
import re
from pathlib import Path


URL = 'https://download.docker.com/linux/ubuntu'
GENERATED_PATH = Path('/etc/apt/sources.list.d/download_docker_com_linux_ubuntu.list')
LEGACY_PATH = Path('/etc/apt/sources.list.d/docker.list')


def list_entries(path, text):
    """Return active one-line Docker repository entries."""
    entries = []
    for line in text.splitlines():
        match = re.match(r'^\s*deb\s+(?:\[([^]]*)\]\s+)?(\S+)\s+(\S+)\s+([^#]+)', line)
        if not match or match[2].rstrip('/') != URL:
            continue
        options = dict(re.findall(r'(?:^|\s)([\w-]+)=([^\s]+)', match[1] or ''))
        entries.append({'path': str(path), 'suite': match[3], 'components': match[4].split(),
                        'signed_by': options.get('signed-by', ''), 'arch': options.get('arch', '').split(',')})
    return entries


def deb822_entries(path, text):
    """Return active Docker entries from the newer deb822 source format."""
    entries = []
    for stanza in re.split(r'\n\s*\n', text):
        fields = {}
        current = None
        for line in stanza.splitlines():
            if line.startswith('#'):
                continue
            if line[:1].isspace() and current:
                fields[current] += ' ' + line.strip()
            elif ':' in line:
                key, value = line.split(':', 1)
                current = key.lower()
                fields[current] = value.strip()
        if fields.get('enabled', 'yes').lower() == 'no' or 'deb' not in fields.get('types', '').split():
            continue
        urls = fields.get('uris', '').split()
        if not any(uri.rstrip('/') == URL for uri in urls):
            continue
        entries.append({'path': str(path), 'suite': fields.get('suites', ''),
                        'components': fields.get('components', '').split(),
                        'signed_by': fields.get('signed-by', ''), 'arch': fields.get('architectures', '').split()})
    return entries


def select_repository(entries, generated_content, suite, arch):
    """Reuse a trusted source; recognize only the exact duplicate created by AI Lab."""
    for entry in entries:
        if (entry['suite'] != suite or entry['components'] != ['stable'] or
                (entry['arch'] not in ([], [''], [arch])) or
                not re.fullmatch(r'/[A-Za-z0-9._/-]+', entry['signed_by'])):
            raise ValueError('Existing Docker apt source needs review before provisioning')

    if not entries:
        return {'selected': None, 'duplicate': None}
    if len(entries) == 1:
        return {'selected': entries[0], 'duplicate': None}

    expected = f'deb [arch={arch} signed-by=/etc/apt/keyrings/docker.asc] {URL} {suite} stable'
    legacy = [item for item in entries if item['path'] == str(LEGACY_PATH)]
    generated = [item for item in entries if item['path'] == str(GENERATED_PATH)]
    if (len(entries) == 2 and len(legacy) == 1 and len(generated) == 1 and
            legacy[0]['signed_by'] == '/etc/apt/keyrings/docker.gpg' and generated_content.strip() == expected):
        return {'selected': legacy[0], 'duplicate': str(GENERATED_PATH)}

    raise ValueError('Multiple Docker apt sources require review; no source was changed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--suite', required=True)
    parser.add_argument('--arch', required=True)
    args = parser.parse_args()
    root = Path('/etc/apt/sources.list.d')
    paths = [Path('/etc/apt/sources.list'), *sorted(root.glob('*.list')), *sorted(root.glob('*.sources'))]
    entries = []
    for path in paths:
        if not path.is_file():
            continue
        text = path.read_text()
        entries.extend(deb822_entries(path, text) if path.suffix == '.sources' else list_entries(path, text))
    generated_content = GENERATED_PATH.read_text() if GENERATED_PATH.is_file() else ''
    try:
        print(json.dumps(select_repository(entries, generated_content, args.suite, args.arch)))
    except ValueError as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
