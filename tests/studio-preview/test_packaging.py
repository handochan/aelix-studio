"""Boundary checks for copying an owned runtime, without fetching or patching wheels."""
import asyncio
import importlib.util
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SOURCE = Path(__file__).resolve().parents[2] / 'scripts/studio-preview/packaging/bundle.py'
spec = importlib.util.spec_from_file_location('preview_bundle', SOURCE)
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)


class PackagingTests(unittest.TestCase):
    def test_copy_refuses_external_symlink(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source'
            source.mkdir()
            (source / 'escape').symlink_to(root / 'external')
            with self.assertRaises(ValueError):
                bundle.copy_tree(source, root / 'copied')

    def test_copy_preserves_internal_links_and_omits_venv_injection(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source'
            source.mkdir()
            (source / 'module.py').write_text('value = 1\n')
            (source / 'alias').symlink_to('module.py')
            (source / '_virtualenv.pth').write_text('import _virtualenv\n')
            bundle.copy_tree(source, root / 'copied')
            self.assertTrue((root / 'copied/alias').is_symlink())
            self.assertEqual((root / 'copied/alias').read_text(), 'value = 1\n')
            self.assertFalse((root / 'copied/_virtualenv.pth').exists())

    def test_copy_refuses_absolute_internal_link(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source'
            source.mkdir()
            (source / 'module.py').write_text('value = 1\n')
            (source / 'absolute').symlink_to(source / 'module.py')
            with self.assertRaises(ValueError):
                bundle.copy_tree(source, root / 'copied')


class SourceWheelAuditTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('source_runtime_audit', SOURCE.with_name('runtime.py'))
        self.audit = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.audit)

    def test_original_members_are_compared_and_install_record_is_excluded(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            wheel = root / 'fixture.whl'
            with zipfile.ZipFile(wheel, 'w') as archive:
                archive.writestr('package/module.py', 'original')
                archive.writestr('package.dist-info/RECORD', 'installer rewrites this')
            (root / 'site/package').mkdir(parents=True)
            (root / 'site/package/module.py').write_text('original')
            self.assertEqual(self.audit.compare_payload(wheel, root / 'site'), 1)
            (root / 'site/package/module.py').write_text('changed')
            with self.assertRaisesRegex(ValueError, 'wheel member changed'):
                self.audit.compare_payload(wheel, root / 'site')

    def test_wheel_member_cannot_escape_the_installed_site(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            wheel = root / 'fixture.whl'
            with zipfile.ZipFile(wheel, 'w') as archive:
                archive.writestr('../escape', 'unsafe')
            with self.assertRaisesRegex(ValueError, 'Unexpected wheel member'):
                self.audit.compare_payload(wheel, root / 'site')


class InstalledNativeFileTests(unittest.TestCase):
    """The acceptance of an installer on every target checks what the installed programs need."""

    def test_checks_the_installed_app_with_the_packages_that_the_installer_declares(self):
        spec = importlib.util.spec_from_file_location('native_acceptance', SOURCE.with_name('acceptance.py'))
        acceptance = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(acceptance)
        checker = acceptance.ROOT / 'packages/shared-scripts/src/native-dependencies.js'
        self.assertTrue(checker.is_file())
        for target, declared in (('linux-x64', 'libgtk-3-0, libnss3'), ('darwin-x64', ''), ('win32-x64', '')):
            with self.subTest(target=target), \
                    patch.object(acceptance.subprocess, 'check_output', return_value=declared + '\n') as read, \
                    patch.object(acceptance.subprocess, 'run') as run:
                acceptance.qualify_native_files(Path('app'), target, Path('installer'))
                run.assert_called_once_with(['node', str(checker), 'app', target, declared], check=True, timeout=300)
                self.assertEqual([call.args[0] for call in read.call_args_list],
                                 [['dpkg-deb', '--field', 'installer', 'Depends']] if declared else [])


class MacIdentityTests(unittest.TestCase):
    """The acceptance on a Mac reads what the app tells macOS about itself."""

    def test_the_bundle_must_name_the_languages_of_the_app(self):
        spec = importlib.util.spec_from_file_location('identity_acceptance', SOURCE.with_name('acceptance.py'))
        acceptance = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(acceptance)
        names = ['en', 'zh_CN', 'zh_TW', 'ja', 'ko', 'tr', 'ru', 'uk', 'pt_BR', 'de', 'es', 'fr']
        for languages, named in ((names, True), (names[:-1], False), (None, False),
                                 ([name.replace('zh_TW', 'zh_CN') for name in names], False)):
            with self.subTest(languages=languages), tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary) / 'Aelix Studio.app'
                (app / 'Contents/Resources').mkdir(parents=True)
                (app / 'Contents/Resources/icon.icns').touch()
                info = {'CFBundleIdentifier': 'ai.aelix.studio', 'CFBundleExecutable': 'Aelix Studio',
                        'CFBundleDisplayName': 'Aelix Studio', 'CFBundleIconFile': 'icon.icns',
                        'CFBundleURLTypes': [{'CFBundleURLSchemes': ['aelix-studio']}]}
                if languages:
                    info['CFBundleLocalizations'] = languages
                (app / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
                check = lambda: acceptance.qualify_installed_identity(Path('Aelix Studio'), app, 'dmg', None)
                if named:
                    check()
                else:
                    with self.assertRaisesRegex(ValueError, 'does not name the languages'):
                        check()


class InstalledLicenseTests(unittest.TestCase):
    """The acceptance of an installer on every target checks the license files of the installed app."""

    def setUp(self):
        spec = importlib.util.spec_from_file_location('license_acceptance', SOURCE.with_name('acceptance.py'))
        self.acceptance = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.acceptance)

    def check(self, notices, names=('LICENSE', 'NOTICE', 'LICENSE.python.txt'), platform='linux', electron='.'):
        with tempfile.TemporaryDirectory() as temporary, patch.object(sys, 'platform', platform):
            app = Path(temporary)
            resources = app / 'resources'
            resources.mkdir()
            for file in [resources / name for name in names] + [
                    app / electron / name for name in ('LICENSE.electron.txt', 'LICENSES.chromium.html')]:
                file.write_text('text\n', encoding='utf-8')
            (resources / 'THIRD-PARTY-NOTICES.txt').write_text(notices, encoding='utf-8')
            self.acceptance.qualify_license_files(app, resources)

    def test_accepts_notices_that_name_packages_from_every_source(self):
        notices = 'Notices\nbetter-sqlite3 12.0.0\nchrome-devtools-mcp 0.16.0\nvite 6.0.0\n'
        self.check(notices)
        self.check(notices, platform='darwin', electron='resources')

    def test_refuses_an_app_without_its_license_or_with_empty_notices(self):
        with self.assertRaisesRegex(ValueError, 'missing: NOTICE, LICENSE.python.txt$'):
            self.check('Notices\n', names=('LICENSE',))
        with self.assertRaisesRegex(ValueError, 'missing: THIRD-PARTY-NOTICES.txt$'):
            self.check('')

    def test_expects_the_electron_licenses_inside_the_app_on_macos(self):
        with self.assertRaisesRegex(ValueError, 'missing: LICENSE.electron.txt, LICENSES.chromium.html$'):
            self.check('Notices\n', platform='darwin')

    def test_refuses_notices_that_miss_a_source(self):
        with self.assertRaisesRegex(ValueError, 'do not name: vite, chrome-devtools-mcp$'):
            self.check('Notices\nbetter-sqlite3 12.0.0\n')


class BerkeleyDbTests(unittest.TestCase):
    """The Linux acceptance looks into installed binaries and tries dbm with the installed Python."""

    def check(self, files, fallback='dbm.dumb\n'):
        spec = importlib.util.spec_from_file_location('dbm_acceptance', SOURCE.with_name('acceptance.py'))
        acceptance = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(acceptance)
        with tempfile.TemporaryDirectory() as temporary, \
                patch.object(acceptance.subprocess, 'check_output', return_value=fallback):
            app = Path(temporary)
            (app / 'lib').mkdir()
            for name, content in files.items():
                (app / 'lib' / name).write_bytes(content)
            acceptance.qualify_without_berkeley_db(app, app / 'python3')

    def test_accepts_text_that_names_it(self):
        self.check({'__init__.py': b'# Berkeley DB\n', 'host': b'\x7fELF other code'})

    def test_refuses_a_binary_that_contains_it(self):
        with self.assertRaisesRegex(ValueError, 'contains Berkeley DB: _dbm.so$'):
            self.check({'_dbm.so': b'\x7fELF code Berkeley DB 6.0.19 code'})

    def test_refuses_a_dbm_that_is_not_the_fallback(self):
        with self.assertRaisesRegex(ValueError, 'fallback: _dbm$'):
            self.check({}, fallback='_dbm\n')


class ChildQuestionTests(unittest.TestCase):
    """The probe's verdict on a native process that speaks the same RPC frames."""

    NATIVE = '''import json, sys
from pathlib import Path
def emit(**event):
    print(json.dumps(event), flush=True)
def finish(text):
    emit(type='tool_execution_end', tool_name='agent', result={'content': [{'text': text}]})
    emit(type='agent_end')
for line in sys.stdin:
    frame = json.loads(line)
    if frame['type'] == 'aelix_control':
        emit(type='response', id=frame['id'], success=True)
    elif frame['type'] == 'prompt' and sys.argv[1] == 'broken':
        finish("tool_call hook handler raised: No module named 'missing'\\nPartial result")
    elif frame['type'] == 'prompt':
        if sys.argv[1] == 'early':
            Path('approved.txt').touch()
        emit(type='extension_ui_request', id='ui-1', method='childApproval', tool={'name': 'write'})
    elif frame == {'type': 'extension_ui_response', 'id': 'ui-1', 'value': 'yes'}:
        Path('approved.txt').touch()
        finish('done')
'''

    def probe(self, behavior):
        source = SOURCE.parents[1] / 'host-release/probes/childQuestion.py'
        spec = importlib.util.spec_from_file_location('child_question', source)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temporary:
            asyncio.run(module.probe([sys.executable, '-c', self.NATIVE, behavior], Path(temporary).resolve()))

    def test_accepts_a_child_that_writes_after_the_answer(self):
        self.probe('asks')

    def test_names_the_reason_when_the_child_never_asks(self):
        with self.assertRaisesRegex(AssertionError, "No module named 'missing'$"):
            self.probe('broken')

    def test_refuses_a_child_that_writes_before_the_answer(self):
        with self.assertRaisesRegex(AssertionError, 'before the answer'):
            self.probe('early')


if __name__ == '__main__':
    unittest.main()
