"""Regression tests for the 6.1.1 maintenance window, without a Docker daemon."""

import json
import unittest
from pathlib import Path
from unittest.mock import patch

import backup
import upgradeOpenWebUI as upgrade


class UpgradeTests(unittest.TestCase):
    def test_pins_match_provisioning_and_backup(self):
        defaults = Path(__file__).resolve().parents[1] / 'roles/docker/defaults/main.yml'
        settings = defaults.read_text().splitlines()
        self.assertIn(f'openwebui_image: {upgrade.IMAGE}', settings)
        self.assertIn(f'openwebui_volume: {upgrade.VOLUME}', settings)
        self.assertEqual(backup.OPENWEBUI_VOLUME, upgrade.VOLUME)

    def test_failed_migration_restores_original_without_removing_either_volume(self):
        source = {
            'Image': upgrade.OLD,
            'State': {'Running': True},
            'Mounts': [{'Name': upgrade.NAME, 'Destination': upgrade.DATA}],
            'HostConfig': {'NetworkMode': 'host'},
            'Config': {'Env': ['PORT=8080', 'OLLAMA_BASE_URL=http://127.0.0.1:11434']},
        }
        calls = []

        def docker(*args, **kwargs):
            calls.append(args)
            if args[0] == 'inspect':
                return json.dumps([source]).encode()
            if args[0] == 'exec':
                return b'synthetic'
            return b''

        def ready(version):
            if version == '0.14.3':
                raise RuntimeError('Synthetic startup failure')

        with patch.object(upgrade, 'docker', side_effect=docker), \
                patch.object(upgrade, 'wait_ready', side_effect=ready), \
                patch.object(upgrade, 'snapshot', return_value={'user': 1}):
            with self.assertRaisesRegex(RuntimeError, 'Synthetic startup failure'):
                upgrade.migrate('192.0.2.1', False)

        self.assertEqual(calls[-4:], [
            ('stop', upgrade.NAME),
            ('rename', upgrade.NAME, 'open-webui-failed-0143'),
            ('rename', upgrade.PREVIOUS, upgrade.NAME),
            ('start', upgrade.NAME),
        ])
        self.assertFalse(any('rm' in call for call in calls))
