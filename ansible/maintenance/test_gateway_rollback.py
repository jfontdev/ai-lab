import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deployGatewayRelease as deploy
from gatewayRelease import previous_entrypoint


class GatewayReleaseTests(unittest.TestCase):
    def test_release_identity_and_rollback(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            mount = root / '5.8-29e2ff7/dist'
            mount.mkdir(parents=True)
            entry = mount / 'server.js'
            entry.touch()
            unit = f'Environment=HOST=192.168.1.42\nBindReadOnlyPaths={mount}:/run/ai-lab-backend/dist\n'
            self.assertEqual(previous_entrypoint(unit, root), entry)

            target = root / 'ai-backend.service'
            with patch.object(deploy, 'UNIT', target), patch.object(deploy, 'run') as run:
                deploy.rollback_unit(unit, '192.168.1.39')
                self.assertEqual(target.read_text(), unit.replace('.42', '.39'))
                self.assertEqual(run.call_args.args[0], ['systemctl', 'start', 'ai-backend'])

            with self.assertRaises(RuntimeError):
                previous_entrypoint(unit + unit, root)
            entry.unlink()
            with self.assertRaises(RuntimeError):
                previous_entrypoint(unit, root)

    def test_verify_only_never_deploys(self):
        ip = '192.168.1.39'
        with (patch('sys.argv', ['deploy', '--verify-only', '--ip', ip, '--confirm-window']),
              patch.dict('os.environ', SUDO_USER='operator'),
              patch('os.geteuid', return_value=0),
              patch.object(deploy, 'current_ip', return_value=ip),
              patch.object(deploy, 'verify_api') as api,
              patch.object(deploy, 'gpu_smoke') as smoke,
              patch.object(deploy, 'playbook') as playbook):
            deploy.main()
            api.assert_called_once_with(ip)
            smoke.assert_called_once_with(ip)
            playbook.assert_not_called()
