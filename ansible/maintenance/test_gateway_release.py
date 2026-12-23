import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deployGatewayRelease as deployment
from create_credentials import openssl


class GatewayReleaseTests(unittest.TestCase):
    def test_guides_require_the_published_v2_alias(self):
        alias = deployment.GUIDES
        target = f"{alias}_v2_{'a' * 64}_{'b' * 64}"

        for name in (None, 'other', target.replace('_v2_', '_v1_'), target):
            aliases = [{'alias_name': alias, 'collection_name': name}] if name else []
            response = io.BytesIO(json.dumps({'result': {'aliases': aliases}}).encode())

            with self.subTest(name=name), patch.object(deployment, 'urlopen', return_value=response):
                if name == target:
                    deployment.check_guides()
                else:
                    with self.assertRaises(RuntimeError):
                        deployment.check_guides()

    def test_guides_are_opt_in_on_both_passes(self):
        owner = type('Owner', (), {'pw_name': 'demo', 'pw_dir': '/home/demo'})
        for enabled in (False, True):
            with patch.object(deployment.subprocess, 'run') as run:
                deployment.playbook(Path('/release'), owner, '192.0.2.1', enabled)

                self.assertEqual(run.call_count, 2)
                for call in run.call_args_list:
                    self.assertEqual('backend_rag_collection_alias=ai_lab_rag_guides' in call.args[0], enabled)

    def test_stage_rejects_different_ca(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, stage, tls = (root / name for name in ('source', 'stage', 'tls'))
            for path in (source, stage, tls):
                path.mkdir()
            for name in ('backend.crt', 'backend.key', 'ca.crt'):
                (source / name).write_text('fixture')
            (tls / 'ca.crt').write_text('different fixture')
            with patch.object(deployment, 'TLS', tls):
                with self.assertRaisesRegex(RuntimeError, 'installed CA'):
                    deployment.stage_leaf(source, stage, '192.0.2.1')

    def test_stage_accepts_matching_leaf_and_rejects_wrong_ip(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, stage, tls = (root / name for name in ('source', 'stage', 'tls'))
            for path in (source, stage, tls):
                path.mkdir()
            openssl(source, 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=Fixture CA', '-keyout', 'ca.key', '-out', 'ca.crt', '-addext', 'basicConstraints=critical,CA:TRUE')
            openssl(source, 'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=fixture',
                    '-keyout', 'backend.key', '-out', 'backend.csr')
            (source / 'leaf.ext').write_text('subjectAltName=IP:192.0.2.1\nextendedKeyUsage=serverAuth\n')
            openssl(source, 'x509', '-req', '-in', 'backend.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
                    '-set_serial', '1', '-days', '1', '-extfile', 'leaf.ext', '-out', 'backend.crt')
            (tls / 'ca.crt').write_bytes((source / 'ca.crt').read_bytes())
            with patch.object(deployment, 'TLS', tls):
                deployment.stage_leaf(source, stage, '192.0.2.1')
                with self.assertRaises(RuntimeError):
                    deployment.stage_leaf(source, stage, '192.0.2.2')

    def test_rollback_restores_previous_unit_with_current_address(self):
        with tempfile.TemporaryDirectory() as temp:
            unit = Path(temp) / 'ai-backend.service'
            previous = '[Service]\nEnvironment=HOST=192.0.2.1\nExecStart=/previous/node server.js\n'
            with patch.object(deployment, 'UNIT', unit), patch.object(deployment, 'run') as command:
                deployment.rollback_unit(previous, '192.0.2.2')
            self.assertEqual(unit.read_text(), previous.replace('192.0.2.1', '192.0.2.2'))
            self.assertEqual([call.args[0] for call in command.call_args_list], [
                ['systemctl', 'stop', 'ai-backend'], ['systemctl', 'daemon-reload'], ['systemctl', 'start', 'ai-backend'],
            ])
