"""Exercise setup and the filesystem guard against disposable directories only."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts/studio-preview'))
from localHome import account_home, guard_studio_home, isolated_environment


class LocalHomeIsolationTests(unittest.TestCase):
    def test_writable_isolated_paths_replace_inherited_home(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            env = isolated_environment(root, {'home': 'real', 'DISPLAY': ':5'})
            for name in ('HOME', 'USERPROFILE', 'CFFIXED_USER_HOME'):
                self.assertEqual(Path(env[name]), root / 'home')
            for name in ('AIONUI_E2E_USER_DATA_DIR', 'AIONUI_DATA_DIR', 'AIONUI_LOG_DIR', 'PYTHONPYCACHEPREFIX'):
                directory = Path(env[name])
                self.assertTrue(directory.is_relative_to(root))
                self.assertTrue(directory.is_dir())
            self.assertNotIn('home', env)
            self.assertEqual(env['DISPLAY'], ':5')

    def test_setup_rejects_account_home_and_an_escaping_profile(self):
        with self.assertRaisesRegex(ValueError, 'scratch root'):
            isolated_environment(account_home(), {})
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, 'escapes scratch'):
                isolated_environment(temporary, {}, logs='../logs')

    def test_guard_detects_nested_log_change_on_abnormal_exit(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            logs = root / 'Library/Logs/Aelix Studio/2026/12/14'
            logs.mkdir(parents=True)
            log = logs / 'aioncore.log'
            log.touch()
            with self.assertRaisesRegex(RuntimeError, 'aioncore[.]log'):
                with guard_studio_home(home=root, ci=''):
                    log.write_text('new log')
                    raise ValueError('simulated launch failure')

    def test_guard_keeps_missing_aliases_in_baseline(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with guard_studio_home(home=root, ci=''):
                pass
            with self.assertRaisesRegex(RuntimeError, '[.]aelix-studio-config'):
                with guard_studio_home(home=root, ci=''):
                    (root / '.aelix-studio-config').mkdir()
