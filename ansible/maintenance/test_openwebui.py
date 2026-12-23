"""Exercise the OpenWebUI preflight with synthetic metadata and no live services."""

import io
import json
import sqlite3
import unittest
from unittest.mock import Mock
from urllib.error import HTTPError

from checkOpenWebUI import check_gateway, connection_status


BASE = 'https://192.0.2.1:3000/v1'


class OpenWebUICheckTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE config (id INTEGER PRIMARY KEY, data TEXT)')

    def save(self, urls, settings, enabled=True):
        config = {'api_base_urls': urls, 'api_configs': settings, 'enable': enabled}
        self.db.execute('INSERT INTO config(data) VALUES (?)', (json.dumps({'openai': config}),))
        return connection_status(self.db, BASE)

    def test_missing_and_duplicate(self):
        self.assertEqual(self.save([], {}), 'missing')
        self.assertEqual(self.save([BASE, BASE + '/'], {}), 'duplicate')

    def test_indexed_settings_take_priority_over_legacy_url(self):
        urls = ['https://example.invalid', BASE + '/']
        settings = {BASE + '/': {'prefix_id': 'lab'}}
        self.assertEqual(self.save(urls, settings), 'configured')
        settings['1'] = {'enable': False}
        self.assertEqual(self.save(urls, settings), 'disabled')
        settings['1'] = {}
        self.assertEqual(self.save(urls, settings), 'unexpected-prefix')
        settings['1']['prefix_id'] = 'lab'
        self.assertEqual(self.save(urls, settings), 'configured')
        self.assertEqual(self.save(urls, settings, False), 'disabled')

    def test_only_401_confirms_anonymous_denial(self):
        for status in (200, 401, 503):
            health = io.BytesIO(b'{"status":"ok"}')
            health.status = 200
            inventory = io.BytesIO() if status == 200 else HTTPError(BASE, status, '', {}, None)
            fetch = Mock(side_effect=[health, inventory])
            if status == 401:
                check_gateway(BASE[:-3], fetch)
            else:
                with self.assertRaises((HTTPError, RuntimeError)):
                    check_gateway(BASE[:-3], fetch)

    def test_per_key_config_after_migration(self):
        self.db.execute('ALTER TABLE config RENAME TO old_config')
        self.db.execute('CREATE TABLE config (key TEXT PRIMARY KEY, value JSON)')
        self.assertEqual(connection_status(self.db, BASE), 'missing')
        self.db.executemany('INSERT INTO config VALUES (?,?)', [
            ('openai.enable', 'true'),
            ('openai.api_base_urls', json.dumps([BASE])),
            ('openai.api_configs', json.dumps({'0': {'prefix_id': 'lab'}})),
        ])
        self.assertEqual(connection_status(self.db, BASE), 'configured')
        self.db.execute("UPDATE config SET value='false' WHERE key='openai.enable'")
        self.assertEqual(connection_status(self.db, BASE), 'disabled')
