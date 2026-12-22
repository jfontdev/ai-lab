"""Maintenance regression tests. All data and Docker interactions are synthetic."""

import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import backup
import rollback


class MaintenanceTests(unittest.TestCase):
    def test_given_sqlite_data_when_archive_restored_then_integrity_and_digest_valid(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / 'data'
            data.mkdir()
            with sqlite3.connect(data / 'webui.db') as database:
                database.execute('CREATE TABLE sample (value TEXT)')
                database.execute('INSERT INTO sample VALUES (?)', ('synthetic',))

            archive = root / 'data.tar.gz'
            backup.create_archive(data, archive)
            backup.verify_archive(archive, sqlite_db=True)
            self.assertEqual(len(backup.checksum(archive)), 64)

    def test_given_archive_failure_when_services_quiesced_then_both_are_restarted(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            running = {'open-webui': True, 'qdrant': True}
            actions = []

            def inspect(name):
                return {'Id': name, 'Image': f'image-{name}', 'State': {'Running': running[name]}}

            def command(argv, **kwargs):
                actions.append(argv)
                if argv[:2] == ['docker', 'stop']:
                    running[argv[-1]] = False
                elif argv[:2] == ['docker', 'start']:
                    running[argv[-1]] = True
                elif argv[:3] == ['docker', 'image', 'save']:
                    (directory / 'images.tar').write_bytes(b'synthetic')
                return subprocess.CompletedProcess(argv, 0, stdout=b'', stderr=b'')

            with patch.object(backup, 'docker_inspect', side_effect=inspect), \
                    patch.object(backup, 'data_source', side_effect=[directory, Path('/home/jordi/ai-stack/qdrant_storage')]), \
                    patch.object(backup, 'record_configuration'), \
                    patch.object(backup, 'run', side_effect=command), \
                    patch.object(backup, 'wait_for_health'), \
                    patch.object(backup, 'create_archive', side_effect=RuntimeError('synthetic failure')):
                with self.assertRaisesRegex(RuntimeError, 'synthetic failure'):
                    backup.backup(directory)

            self.assertEqual([action[-1] for action in actions if action[:2] == ['docker', 'start']],
                             ['qdrant', 'open-webui'])
            self.assertTrue(all(running.values()))
            self.assertFalse((directory / 'SHA256SUMS').exists())

    def test_given_preserved_original_when_rollback_then_replacement_is_renamed_not_deleted(self):
        original = {'Id': 'original', 'State': {'Running': False}}
        replacement = {'Id': 'replacement', 'State': {'Running': True}}
        actions = []
        with patch.object(rollback, 'inspect_optional', side_effect=[replacement, original, None]), \
                patch.object(rollback, 'run', side_effect=lambda argv, **_: actions.append(argv)):
            rollback.restore_qdrant('original', 'fixture')

        self.assertEqual(actions, [
            ['docker', 'stop', '--time', '30', 'qdrant'],
            ['docker', 'rename', 'qdrant', 'qdrant-rolled-back-fixture'],
            ['docker', 'rename', 'qdrant-pre-rebind', 'qdrant'],
            ['docker', 'start', 'qdrant'],
        ])

    def test_given_original_unit_when_restored_then_exact_content_and_mode_return(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            live = root / 'live.service'
            live.write_text('replacement')
            extracted = root / 'archive'
            source = extracted / live.relative_to('/')
            source.parent.mkdir(parents=True)
            source.write_text('original')
            source.chmod(0o640)

            rollback.restore_file(extracted, str(live))
            self.assertEqual(live.read_text(), 'original')
            self.assertEqual(live.stat().st_mode & 0o777, 0o640)


if __name__ == '__main__':
    unittest.main()
