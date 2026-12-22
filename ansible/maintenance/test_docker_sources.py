"""Regression scenarios for existing Docker apt repositories."""

import importlib.util
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / 'roles/base/files/inspect_docker_sources.py'
SPEC = importlib.util.spec_from_file_location('inspect_docker_sources', MODULE_PATH)
SOURCES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SOURCES)


class DockerSourceTests(unittest.TestCase):
    def setUp(self):
        self.legacy = 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable\n'
        self.generated = self.legacy.replace('docker.gpg', 'docker.asc')
        self.old = SOURCES.list_entries(SOURCES.LEGACY_PATH, self.legacy)
        self.new = SOURCES.list_entries(SOURCES.GENERATED_PATH, self.generated)

    def select(self, entries, content=''):
        return SOURCES.select_repository(entries, content, 'noble', 'amd64')

    def test_given_empty_apt_sources_when_inspected_then_new_repository_is_needed(self):
        self.assertIsNone(self.select([])['selected'])

    def test_given_legacy_key_when_inspected_then_existing_repository_is_reused(self):
        self.assertTrue(self.select(self.old)['selected']['signed_by'].endswith('docker.gpg'))

    def test_given_managed_source_when_inspected_then_it_is_reused(self):
        self.assertIsNone(self.select(self.new, self.generated)['duplicate'])

    def test_given_exact_duplicate_when_inspected_then_only_generated_entry_is_disabled(self):
        selection = self.select(self.old + self.new, self.generated)
        self.assertEqual(selection['duplicate'], str(SOURCES.GENERATED_PATH))
        self.assertEqual(selection['selected']['path'], str(SOURCES.LEGACY_PATH))

    def test_given_modified_duplicate_when_inspected_then_manual_review_is_required(self):
        with self.assertRaises(ValueError):
            self.select(self.old + self.new, self.generated + '# modified')

    def test_given_deb822_source_when_inspected_then_existing_key_is_reused(self):
        text = ('Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\n'
                'Components: stable\nArchitectures: amd64\nSigned-By: /etc/apt/keyrings/docker.gpg\n')
        entries = SOURCES.deb822_entries(Path('/etc/apt/sources.list.d/docker.sources'), text)
        self.assertTrue(self.select(entries)['selected']['signed_by'].endswith('docker.gpg'))


if __name__ == '__main__':
    unittest.main()
