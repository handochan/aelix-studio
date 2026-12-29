"""Failure regressions for the disposable Preview preparation boundary."""
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('preview_prepare', ROOT / 'scripts/studio-preview/prepare.py')
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class PreparationTests(unittest.TestCase):
    def test_standalone_selection_ignores_minor_version_alias(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            installation = root / 'cpython-3.12.13-macos-aarch64-none'
            (installation / 'bin').mkdir(parents=True)
            (installation / 'bin/python3').write_text('owned interpreter')
            (root / 'cpython-3.12-macos-aarch64-none').symlink_to(installation, target_is_directory=True)
            self.assertEqual(prepare.managed_python(root, system='darwin'), installation / 'bin/python3')

    def test_standalone_selection_refuses_ambiguous_installations(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for version in ('3.12.12', '3.12.13'):
                (root / ('cpython-' + version)).mkdir()
            with self.assertRaisesRegex(ValueError, 'one owned standalone'):
                prepare.managed_python(root, system='darwin')

    def test_standalone_selection_refuses_external_interpreter(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            installation = root / 'cpython-fixture'
            (installation / 'bin').mkdir(parents=True)
            (installation / 'bin/python3').symlink_to(Path(__file__).resolve())
            with self.assertRaisesRegex(ValueError, 'escapes'):
                prepare.managed_python(root, system='darwin')

    def test_windows_standalone_uses_owned_executable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            installation = root / 'cpython-3.12.15-windows-x86_64-none'
            installation.mkdir()
            (installation / 'python.exe').write_bytes(b'owned executable')
            self.assertEqual(prepare.managed_python(root, system='win32'), installation / 'python.exe')

    def standalone(self, root, *modules):
        """A standalone installation with the given extension modules, as uv lays it out on Linux."""
        installation = root / 'cpython-3.12.13-linux-x86_64-gnu'
        modules_directory = installation / 'lib/python3.12/lib-dynload'
        modules_directory.mkdir(parents=True)
        for name in modules:
            (modules_directory / name).write_bytes(b'module')
        return installation / 'bin/python3', modules_directory

    def test_linux_python_is_prepared_without_the_dbm_module(self):
        suffix = '.cpython-312-x86_64-linux-gnu.so'
        with tempfile.TemporaryDirectory() as temporary:
            python, modules = self.standalone(Path(temporary), '_dbm' + suffix, '_crypt' + suffix)
            prepare.leave_out_dbm(python, system='darwin')
            self.assertTrue((modules / ('_dbm' + suffix)).exists())
            prepare.leave_out_dbm(python, system='linux')
            self.assertEqual([entry.name for entry in modules.iterdir()], ['_crypt' + suffix])

    def test_linux_python_with_another_layout_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            python, _ = self.standalone(Path(temporary), '_crypt.cpython-312-x86_64-linux-gnu.so')
            with self.assertRaisesRegex(ValueError, 'one _dbm module'):
                prepare.leave_out_dbm(python, system='linux')

    def test_linux_wheels_fit_the_oldest_promised_system(self):
        for target, platform in (('linux-x64', 'x86_64-manylinux_2_31'), ('linux-arm64', 'aarch64-manylinux_2_31')):
            self.assertEqual(prepare.wheel_platform(target, '2.31'), ['--python-platform', platform])
        for target in ('darwin-arm64', 'darwin-x64', 'win32-x64'):
            self.assertEqual(prepare.wheel_platform(target, '2.31'), [])

    def test_host_architecture_aliases_and_unsupported_platform(self):
        for system, machine, expected in (
                ('win32', 'AMD64', 'win32-x64'), ('linux', 'aarch64', 'linux-arm64'),
                ('darwin', 'arm64', 'darwin-arm64'), ('darwin', 'x86_64', 'darwin-x64')):
            with self.subTest(system=system, machine=machine):
                self.assertEqual(prepare.host_target(system, machine), expected)
        with self.assertRaisesRegex(ValueError, 'Unsupported host'):
            prepare.host_target('linux', 'i686')

    def test_zip_traversal_or_link_is_refused_before_writing(self):
        for name, mode in (('../escape', 0), ('C:escape', 0), ('folder\\escape', 0), ('link', 0o120777)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                archive = root / 'source.zip'
                with zipfile.ZipFile(archive, 'w') as output:
                    output.writestr('safe.txt', b'safe')
                    member = zipfile.ZipInfo(name)
                    member.filename = name  # Preserve hostile raw separators on Windows too.
                    member.external_attr = mode << 16
                    output.writestr(member, b'unsafe')
                with self.assertRaisesRegex(ValueError, 'Unsafe archive'):
                    prepare.extract(archive, root / 'output')
                self.assertFalse((root / 'output/safe.txt').exists())

    def test_cached_archive_with_wrong_digest_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / 'archive'
            target.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'Checksum mismatch'):
                prepare.download('https://unused.invalid', target, '0' * 64)

    def test_native_release_requires_published_and_pinned_wheel_hashes(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            wheel = directory / 'aelix-0.1.1-py3-none-any.whl'
            wheel.write_bytes(b'release wheel')
            sha256 = prepare.digest(wheel)
            sums = directory / 'SHA256SUMS'
            sums.write_text(f'{sha256}  {wheel.name}\n{"0" * 64}  aelix-0.1.1.tar.gz\n')
            native = {
                'sourceTag': {'repository': 'https://unused.invalid/aelix', 'tag': 'v0.1.1'},
                'sha256sums': prepare.digest(sums),
                'wheels': [{'filename': wheel.name, 'sha256': sha256}],
            }
            self.assertEqual(prepare.download_native_wheels(native, directory), [wheel])
            wheel.write_bytes(b'changed wheel')
            with self.assertRaisesRegex(ValueError, 'Checksum mismatch: aelix'):
                prepare.download_native_wheels(native, directory)
            sums.write_text(f'{"0" * 64}  {wheel.name}\n')
            with self.assertRaisesRegex(ValueError, 'Checksum mismatch: SHA256SUMS'):
                prepare.download_native_wheels(native, directory)
            native['sha256sums'] = prepare.digest(sums)
            with self.assertRaisesRegex(ValueError, 'Native release checksum differs from pin'):
                prepare.download_native_wheels(native, directory)

    def test_archive_traversal_is_refused_before_writing(self):
        with tempfile.TemporaryDirectory() as temporary:
            archive = Path(temporary) / 'source.tar'
            with tarfile.open(archive, 'w') as output:
                for name in ('safe.txt', '../escaped.txt'):
                    member = tarfile.TarInfo(name)
                    member.size = 4
                    output.addfile(member, io.BytesIO(b'test'))
            with self.assertRaisesRegex(ValueError, 'Unsafe archive'):
                prepare.extract(archive, Path(temporary) / 'output')
            self.assertFalse((Path(temporary) / 'output/safe.txt').exists())

    def test_archive_link_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            archive = Path(temporary) / 'source.tar'
            with tarfile.open(archive, 'w') as output:
                member = tarfile.TarInfo('link')
                member.type = tarfile.SYMTYPE
                member.linkname = '/tmp/elsewhere'
                output.addfile(member)
            with self.assertRaisesRegex(ValueError, 'Unsafe archive'):
                prepare.extract(archive, Path(temporary) / 'output')



if __name__ == '__main__':
    unittest.main()
