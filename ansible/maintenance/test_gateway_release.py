import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deployGatewayRelease as deployment
from create_credentials import openssl


class GatewayReleaseTests(unittest.TestCase):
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
