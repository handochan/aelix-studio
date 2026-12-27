"""Exercise setup, the real-home guard and the bundle bytecode check against disposable directories only."""
import datetime
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/studio-preview'))
import localHome
from localHome import account_home, bytecode_for, guard_studio_home, isolated_environment


def at(day, hour, minute=0):
    return datetime.datetime(2026, 12, day, hour, minute)


def link(target, alias):
    if os.name == 'nt':
        subprocess.run(['cmd', '/d', '/c', 'mklink', '/J', str(alias), str(target)], check=True,
                       stdout=subprocess.DEVNULL)
    else:
        alias.symlink_to(target, target_is_directory=True)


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

    def test_production_defaults_leave_out_the_test_overrides(self):
        with tempfile.TemporaryDirectory() as temporary:
            env = isolated_environment(temporary, {'AIONUI_DATA_DIR': '/operator'}, overrides=False)
            self.assertEqual([env.get(name) for name in ('AIONUI_E2E_USER_DATA_DIR', 'AIONUI_DATA_DIR',
                                                          'AIONUI_LOG_DIR')], [None, None, None])

    def test_setup_rejects_account_home_and_an_escaping_profile(self):
        with self.assertRaisesRegex(ValueError, 'scratch root'):
            isolated_environment(account_home(), {})
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, 'escapes scratch'):
                isolated_environment(temporary, {}, logs='../logs')

    def test_setup_rejects_a_scratch_alias_that_leaves_the_scratch_root(self):
        with tempfile.TemporaryDirectory() as temporary, tempfile.TemporaryDirectory() as elsewhere:
            root = Path(temporary).resolve()
            for name in ('home', 'studio'):
                (root / name).mkdir()
            link(root / 'studio', root / 'inside')
            link(root / 'inside', root / 'home/.aelix-studio-dev')
            isolated_environment(root, {})
            link(elsewhere, root / 'hop')
            link(root / 'hop', root / 'home/.aelix-studio')
            with self.assertRaisesRegex(ValueError, r'alias escapes its profile: \.aelix-studio$'):
                isolated_environment(root, {})


class RealHomeGuardTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.home = Path(self.directory.name).resolve()
        self.logs = self.home / 'Library/Logs/Aelix Studio'
        self.log = self.logs / '2026/12/13/2026-12-13.log'
        self.log.parent.mkdir(parents=True)
        self.log.write_text('owner session\n')
        self.scratch = tempfile.TemporaryDirectory()
        self.root = str(Path(self.scratch.name).resolve())
        self.reports = []

    def tearDown(self):
        self.directory.cleanup()
        self.scratch.cleanup()

    def guard(self, start=at(14, 9), end=at(14, 10)):
        times = [start, end]
        return guard_studio_home(home=self.home, roots=[self.root], environ={}, log=self.reports.append,
                                 now=lambda: times.pop(0) if times else end)

    def write(self, relative, text):
        path = self.logs / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_retargeted_alias_link_chain_fails(self):
        hop, alias = self.home / 'hop', self.home / '.aelix-studio'
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            link(first, hop)
            link(hop, alias)
            with self.assertRaisesRegex(RuntimeError, r'\.aelix-studio changed'):
                with self.guard():
                    os.rmdir(hop) if os.name == 'nt' else hop.unlink()
                    link(second, hop)

    def test_missing_alias_stays_in_the_baseline(self):
        with self.assertRaisesRegex(RuntimeError, r'\.aelix-studio-config changed'):
            with self.guard():
                (self.home / '.aelix-studio-config').mkdir()

    def test_unattributed_growth_of_the_account_log_is_reported(self):
        with self.guard():
            # The guard counts bytes; without newline='' Windows text mode would write CRLF and add one.
            with self.log.open('a', newline='') as stream:
                stream.write('owner activity\n')
        self.assertEqual(len(self.reports), 1)
        self.assertRegex(self.reports[0], r'2026-12-13\.log gained 15 bytes.*reported, not failed')

    def test_appended_scratch_root_fails_also_on_abnormal_exit(self):
        with self.assertRaisesRegex(RuntimeError, r"2026-12-13\.log contains this run's scratch path"):
            with self.guard():
                with self.log.open('a') as stream:
                    stream.write(f'[aioncore] starting: host --data-dir {self.root}/studio/aionui\n')
                raise ValueError('simulated launch failure')

    def test_dated_rollover_within_the_run_and_across_midnight_passes(self):
        with self.guard(at(14, 23, 58), at(15, 0, 2)):
            self.write('2026/12/14/2026-12-14.old.log', 'owner rotation\n')
            self.write('2026/12/14/2026-12-14.aioncore.log', 'owner host\n')
            self.write('2026/12/14/2026-12-14.aionrs.log', 'owner host agent\n')
            self.write('2026/12/15/2026-12-15.log', 'owner after midnight\n')
        self.assertEqual(len(self.reports), 4)

    def test_dated_file_outside_the_run_fails(self):
        with self.assertRaisesRegex(RuntimeError, r'2026/12/15 is a new directory'):
            with self.guard():
                self.write('2026/12/15/2026-12-15.log', 'tomorrow\n')

    def test_file_of_another_day_in_an_existing_dated_directory_fails(self):
        (self.logs / '2026/12/14').mkdir()
        # The first is named for another day, the second belongs to a day outside the run.
        for name in ('2026/12/14/2026-12-13.log', '2026/12/13/2026-12-13.aionrs.log'):
            with self.subTest(name), self.assertRaisesRegex(RuntimeError, f'{re.escape(name)} is a new file'):
                with self.guard():
                    self.write(name, 'unexpected\n')

    def test_new_dated_file_with_the_scratch_root_fails(self):
        for writer in ('aioncore', 'aionrs'):
            name = f'2026-12-14.{writer}.log'
            with self.subTest(name), self.assertRaisesRegex(
                    RuntimeError, re.escape(name) + " contains this run's scratch path"):
                with self.guard():
                    self.write(f'2026/12/14/{name}', f'data_dir={self.root}\n')

    def test_change_of_the_account_home_refuses_every_later_guard(self):
        with (mock.patch.object(localHome, 'account_home', return_value=self.home),
              mock.patch.object(localHome, '_real_home_failure', None)):
            with self.assertRaisesRegex(RuntimeError, r'\.aelix-studio changed'):
                with guard_studio_home(environ={}):
                    (self.home / '.aelix-studio').mkdir()
            launched = []
            with self.assertRaisesRegex(RuntimeError, r'\.aelix-studio changed'):
                with guard_studio_home(environ={}):
                    launched.append('must not start')
            self.assertEqual(launched, [])

    def test_structural_log_changes_fail(self):
        cases = {
            'removed': (lambda: self.log.unlink(), 'was removed'),
            'type': (lambda: (self.log.unlink(), self.log.mkdir()), 'changed type'),
            'new': (lambda: self.write('2026/12/13/notes.txt', 'x'), 'is a new file'),
            'symlink': (lambda: link(self.root, self.logs / '2026/12/13/2026-12-13.old.log'), 'is a new symlink'),
        }
        for name, (change, message) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as temporary:
                self.home = Path(temporary).resolve()
                self.logs = self.home / 'Library/Logs/Aelix Studio'
                self.log = self.logs / '2026/12/13/2026-12-13.log'
                self.log.parent.mkdir(parents=True)
                self.log.write_text('owner session\n')
                with self.assertRaisesRegex(RuntimeError, message):
                    with self.guard():
                        change()

    def test_linux_profile_root_is_watched(self):
        with self.assertRaisesRegex(RuntimeError, r'\.config/Aelix Studio changed'):
            with self.guard():
                (self.home / '.config/Aelix Studio').mkdir(parents=True)

    def test_only_disposable_github_hosted_runners_skip(self):
        hosted = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}
        with guard_studio_home(home=self.home, environ=hosted):
            (self.home / '.aelix-studio').mkdir()
        with self.assertRaisesRegex(RuntimeError, r'\.aelix-studio-dev changed'):
            with guard_studio_home(home=self.home, environ={'CI': '1'}):
                (self.home / '.aelix-studio-dev').mkdir()


class BundleBytecodeGateTests(unittest.TestCase):
    """The permission and subagent smokes challenge the product with PYTHONDONTWRITEBYTECODE=0."""

    def challenge(self, launcher_source):
        """Run a product-launched descendant the way the isolated smokes do and return the gate's findings."""
        with tempfile.TemporaryDirectory(prefix='studio-bytecode-gate-') as temporary:
            root = Path(temporary).resolve()
            payload, sandbox = root / 'payload', root / 'sandbox'
            site = payload / 'native-site'
            site.mkdir(parents=True)
            (site / 'delegated_probe.py').write_text('value = 1\n')
            if os.name == 'nt':
                for name in ('win32/lib', 'Pythonwin', 'pywin32_system32'):
                    (site / name).mkdir(parents=True)
                (site / 'pywin32_bootstrap.py').write_text('')
            (payload / 'launch.py').write_text(launcher_source, encoding='utf-8')
            sandbox.mkdir()
            # The permission smoke runs the bundled interpreter through an owned alias into the payload.
            alias = sandbox / 'bundled'
            link(payload, alias)
            env = isolated_environment(sandbox, dict(os.environ, PYTHONDONTWRITEBYTECODE='0'))
            code = ('import os,subprocess,sys; subprocess.check_call([sys.executable,"-c","import delegated_probe"],'
                    f'env=dict(os.environ,PYTHONPATH={str(alias / "native-site")!r}))')
            result = subprocess.run([sys.executable, '-I', '-S', '-B', str(alias / 'launch.py'), 'helper', '-c', code],
                                    env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(list(payload.rglob('__pycache__')), [])
            return bytecode_for(env['PYTHONPYCACHEPREFIX'], (payload,))

    def test_product_launcher_keeps_descendant_bytecode_out_of_the_scratch_prefix(self):
        source = (ROOT / 'scripts/studio-preview/packaging/launch.py').read_text(encoding='utf-8')
        self.assertEqual(self.challenge(source), [])

    def test_gate_fails_when_the_launcher_stops_forcing_no_bytecode(self):
        source = (ROOT / 'scripts/studio-preview/packaging/launch.py').read_text(encoding='utf-8')
        forcing = "os.environ['PYTHONDONTWRITEBYTECODE'] = '1'\n"
        self.assertIn(forcing, source)
        # The payload inventory stays unchanged here; only the prefix check sees the regression.
        found = self.challenge(source.replace(forcing, ''))
        self.assertEqual([path.name.split('.')[0] for path in found], ['delegated_probe'])


if __name__ == '__main__':
    unittest.main()
