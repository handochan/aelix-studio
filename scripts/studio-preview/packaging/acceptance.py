"""Install/extract the current host artifact in an owned Unicode/space path and exercise the real UI."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import textwrap
import zipfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).parents[1]))
from prepare import host_target, venv_path
from localHome import guard_studio_home, isolated_environment
sys.path.insert(0, str(Path(__file__).parents[1] / 'host-release'))
from identity import host_identity, macho_code_identity
sys.path.insert(0, str(Path(__file__).parent))
from auditedSessions import AuditedSessions

# Current recipe: NSIS extraction plus a second extraction/robocopy repair.
# Both installs in same-tree CI 42005842920 passed their individual 300s limits.
# Allow 2x that qualified bound (600s), including probes, never extended by progress.
WINDOWS_INSTALL_TIMEOUT = 600
INSTALL_PROGRESS_INTERVAL = 30
INSTALL_PROBE_TIMEOUT = 5
# Keep one bounded recapture for incomplete Linux measurements. macOS Intel
# hit the qualifier's 180s deadline in PR Checks run 44986691773 (Studio #116).
# The upgrade qualification adds real pip installs, an index lookup and Git fetches.
EXTENSIONS_CAPTURE_TIMEOUT = 300
# Twelve passing macOS Intel jobs needed 476 to 571s for the phases alone. When the machine was slower during this check,
# the last phase, the online upgrades, was still going at the old limit of 600s. What the check accepts is unchanged.
DARWIN_X64_EXTENSIONS_CAPTURE_TIMEOUT = 900
# Three passing linux-x64 jobs of 2026-12-28 needed 280 to 380s for the phases alone. A fourth reached the old limit of
# 420s before its capture was evaluated (Studio #179). What the audit accepts is unchanged.
LINUX_EXTENSIONS_CAPTURE_TIMEOUT = 660
EXTENSIONS_SIGNATURE_TIMEOUT = 60
# This limit stops only node, which would leave the app open. So the check ends itself earlier: after at most 120
# seconds for the launch, 300 for the check, 30 for the screenshot of a failure and 40 for closing the app.
SESSION_HOLDER_TIMEOUT = 540

INSTALL_PROGRESS_PROBE = r"""
$ErrorActionPreference = 'Stop'
$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:STUDIO_INSTALL_PID)
$files = @(if (Test-Path -LiteralPath $env:STUDIO_INSTALL_DIR) {
  Get-ChildItem -LiteralPath $env:STUDIO_INSTALL_DIR -Recurse -File -Force -ErrorAction Stop
})
$size = ($files | Measure-Object -Property Length -Sum).Sum
[pscustomobject]@{
  files = $files.Count; bytes = [double]$size
  cpuSeconds = ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000000
  readBytes = [double]$p.ReadTransferCount; writeBytes = [double]$p.WriteTransferCount
} | ConvertTo-Json -Compress
"""


def provider_capture_timeout(target):
    """Seconds for providerSmoke.py: more than its own budget, for what it does before and after it."""
    # 30s more, and 90s on the Intel Mac runner, which needed up to 41s to hash the runtime before and after.
    return 990 if target == 'darwin-x64' else 480


def permission_capture_timeout(target):
    """Seconds for host-release/smoke.py: more than its flow in the window, for what it does before and after it."""
    return 780 if target == 'darwin-x64' else 480


def installer_progress(process, destination, timeout):
    """Collect bounded numeric diagnostics, without file names or command lines."""
    try:
        result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', INSTALL_PROGRESS_PROBE],
                                env=dict(os.environ, STUDIO_INSTALL_PID=str(process.pid), STUDIO_INSTALL_DIR=str(long_path(destination))),
                                capture_output=True, text=True, encoding='utf-8', check=True, timeout=timeout)
        values = json.loads(result.stdout)
        sample = {key: values[key] for key in ('files', 'bytes', 'cpuSeconds', 'readBytes', 'writeBytes')}
        if any(type(value) not in (int, float) or not math.isfinite(value) or value < 0 for value in sample.values()):
            raise ValueError('Invalid installer counters')
        return dict(sample, status='collected')
    except subprocess.TimeoutExpired:
        return dict(status='probe_timeout')
    except (OSError, subprocess.CalledProcessError, ValueError, KeyError, TypeError):
        return dict(status='unavailable')


def stop_installer(process):
    """Stop only the owned installer tree; bound cleanup separately from installation."""
    try:
        result = subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                                capture_output=True, timeout=15, check=False)
        tree_stopped = result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        tree_stopped = False
    if process.poll() is None:
        process.kill()
    process.wait(timeout=5)
    return dict(treeStopSucceeded=tree_stopped, exitCode=process.returncode)


def windows_installer(artifact, destination, receipt_path, phase, check=True):
    """Supervise the existing NSIS command and retain progress on every exit path."""
    # /D must remain the final unquoted tail, passed directly to CreateProcess.
    command = subprocess.list2cmdline([str(artifact), '/S']) + ' /D=' + str(destination)
    receipt = json.loads(receipt_path.read_text(encoding='utf-8')) if receipt_path.exists() else dict(attempts=[])
    attempt = dict(phase=phase, status='running', timeoutSeconds=WINDOWS_INSTALL_TIMEOUT,
                   durationSeconds=0, exitCode=None, progress=[])
    receipt['attempts'].append(attempt)
    receipt_path.parent.mkdir(parents=True, exist_ok=True)

    def save():
        receipt_path.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')

    process = None
    failure = None
    started = time.monotonic()
    deadline = started + WINDOWS_INSTALL_TIMEOUT
    next_probe = started
    save()
    try:
        process = subprocess.Popen(command, shell=False)
        while True:
            now = time.monotonic()
            remaining = deadline - now
            if remaining <= 0:
                attempt['status'] = 'timed_out'
                raise subprocess.TimeoutExpired(command, WINDOWS_INSTALL_TIMEOUT)
            if process.poll() is not None:
                break
            if now >= next_probe:
                sample = installer_progress(process, destination, min(INSTALL_PROBE_TIMEOUT, remaining))
                sample['elapsedSeconds'] = round(time.monotonic() - started, 3)
                attempt['progress'].append(sample)
                save()
                print('Windows installer progress:', json.dumps(dict(phase=phase, **sample)), flush=True)
                next_probe = time.monotonic() + INSTALL_PROGRESS_INTERVAL
                continue
            try:
                process.wait(timeout=min(1, remaining, next_probe - now))
            except subprocess.TimeoutExpired:
                pass
        attempt.update(status='passed' if process.returncode == 0 else 'failed', exitCode=process.returncode)
        if check and process.returncode:
            raise subprocess.CalledProcessError(process.returncode, command)
        return attempt
    except BaseException as error:
        failure = error
        if attempt['status'] == 'running':
            attempt['status'] = 'failed'
        raise
    finally:
        attempt['durationSeconds'] = round(time.monotonic() - started, 3)
        # A full disk must not leave the installer tree running or mask the
        # triggering failure. Persist evidence first, but always perform cleanup.
        try:
            try:
                save()
            except OSError:
                if failure is None:
                    raise
        finally:
            if process is not None and process.poll() is None:
                try:
                    attempt['cleanup'] = stop_installer(process)
                except (OSError, subprocess.TimeoutExpired):
                    attempt['cleanup'] = dict(treeStopSucceeded=False)
                try:
                    save()
                except OSError:
                    if failure is None:
                        raise
        print('Windows installer result:', json.dumps({key: value for key, value in attempt.items() if key != 'progress'}), flush=True)


# Qualification-only diagnostics never include raw resource bytes or extra filenames.
BUNDLE_VERIFIER = r"""
const fs = require('node:fs'), path = require('node:path');
const api = require(process.argv[1]);
try { api.verifyDefaultHostBundle(process.argv[2], process.argv[3]); }
catch (error) {
  let diagnostic = { status: 'unavailable' };
  try {
    const expected = JSON.parse(fs.readFileSync(path.join(process.argv[2], 'manifest.json'), 'utf8')).inventory;
    const actual = api.inventory(process.argv[2]);
    const missing = Object.keys(expected).filter(key => !(key in actual));
    const changed = Object.keys(expected).filter(key => key in actual && expected[key] !== actual[key]);
    const sample = keys => keys.filter(key => /^[a-zA-Z0-9_./@-]{1,384}$/.test(key)).sort().slice(0, 8);
    diagnostic = { status: 'compared', expectedCount: Object.keys(expected).length,
      actualCount: Object.keys(actual).length, missingCount: missing.length, changedCount: changed.length,
      extraCount: Object.keys(actual).filter(key => !(key in expected)).length,
      missingPublicPaths: sample(missing), changedPublicPaths: sample(changed) };
  } catch { /* Never serialize arbitrary exceptions or resource bytes. */ }
  fs.writeFileSync(process.argv[4], JSON.stringify(diagnostic, null, 2) + '\n');
  throw error;
}
"""


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_failure_receipt(output):
    """Preserve this run's completed failed audit evidence, never a stale pass."""
    try:
        current = json.loads(output.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        current = {}
    # main() resets the file to running. A saved smoke verdict belongs to this run.
    if 'smokeStatus' in current:
        current['status'] = 'failed'
        output.write_text(json.dumps(current, indent=2) + '\n', encoding='utf-8')
        return
    # Preserve interrupted recapture evidence before the smoke verdict exists.
    if current.get('status') == 'failed' and 'auditedSessions' in current and (current.get('failedAudits') or current.get('outboundRecaptures', 0)):
        return
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({'status': 'failed', 'target': host_target()}) + '\n', encoding='utf-8')


def preserve_recapture_failure(output, audits, target):
    """Keep this run's recapture evidence if final acceptance/cleanup aborts."""
    summary = audits.recapture_summary()
    if summary['outboundRecaptures']:
        output.write_text(json.dumps(dict(status='failed', target=target,
            failedAudits=audits.failed, auditedSessions=audits.sessions,
            outboundControls=audits.controls, **summary), indent=2)+'\n', encoding='utf-8')



def long_path(path):
    path = Path(path).resolve()
    value = str(path)
    if os.name == 'nt' and not value.startswith('\\\\?\\'):
        return Path('\\\\?\\UNC\\' + value[2:] if value.startswith('\\\\') else '\\\\?\\' + value)
    return path


def runtime_inventory(payload):
    import stat
    inventory = {'.': (payload.lstat().st_mode, None)}
    for file in payload.rglob('*'):
        mode = file.lstat().st_mode
        content = os.readlink(file) if stat.S_ISLNK(mode) else digest(file) if stat.S_ISREG(mode) else None
        inventory[str(file.relative_to(payload))] = (mode, content)
    return inventory


def release_signing_required():
    return os.environ.get('STUDIO_RELEASE_SIGNING') == 'required'


def verify_app_signature(app):
    subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True,
                   timeout=EXTENSIONS_SIGNATURE_TIMEOUT)
    if release_signing_required():
        team = os.environ.get('APPLE_TEAM_ID', '')
        if not re.fullmatch(r'[A-Z0-9]{10}', team):
            raise ValueError('Missing Apple Developer Team ID for qualification')
        requirement = ('=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
                       f' and certificate leaf[subject.OU] = "{team}"')
        subprocess.run(['codesign', '--verify', '--strict', '-R', requirement, str(app)], check=True,
                       timeout=EXTENSIONS_SIGNATURE_TIMEOUT)
        subprocess.run(['xcrun', 'stapler', 'validate', str(app)], check=True,
                       timeout=EXTENSIONS_SIGNATURE_TIMEOUT)


def qualify_extensions(audits, env, payload, app, kind, installed_python, report_path, *, capture_timeout):
    before = runtime_inventory(payload)
    try:
        audits.run('extensions', [
            'node', '--import', 'tsx', str(ROOT / 'packages/web-host/tests/extensionInstallerQualification.ts'),
            str(payload), str(report_path),
        ], env=env, timeout=capture_timeout, roots=(installed_python,), required=(installed_python,))
        if audits.enabled:
            audit = audits.sessions[-1]
            if any(audit[field] for field in ('wholeAppExternalAttempts', 'wholeAppUnparsedRecords',
                                              'wholeAppClassificationErrors')):
                raise RuntimeError('Extension qualification emitted external or unclassified network activity')
    finally:
        if runtime_inventory(payload) != before:
            raise RuntimeError('Extension qualification changed the installed runtime')
        if kind == 'dmg':
            verify_app_signature(app)
    report = json.loads(report_path.read_text(encoding='utf-8'))
    report.update(installedRuntimeUnchanged=True, appSignatureVerifiedAfter=kind == 'dmg',
                  adHocSignatureVerifiedAfter=kind == 'dmg' and not release_signing_required())
    report_path.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')


def record_extension_qualification(report, output, audits, verify, *, signature=False):
    """Checkpoint the existing smoke verdict before adding the independent extension result."""
    smoke_status = report['status']
    report['smokeStatus'] = smoke_status
    report['status'] = 'running'
    target = report['target']
    capture_timeout = EXTENSIONS_CAPTURE_TIMEOUT
    if target == 'darwin-x64':
        capture_timeout = DARWIN_X64_EXTENSIONS_CAPTURE_TIMEOUT
    elif target.startswith('linux-'):
        capture_timeout = LINUX_EXTENSIONS_CAPTURE_TIMEOUT
    verdict = dict(status='running', captureTimeoutSeconds=capture_timeout,
                   totalTimeoutSeconds=audits.time_budget(capture_timeout),
                   timeoutScope='audit-supervisor' if audits.enabled else 'qualifier-command',
                   bundleInventoryOutsideTimeout=True,
                   signatureTimeoutSeconds=EXTENSIONS_SIGNATURE_TIMEOUT if signature else None)
    report['extensionQualification'] = verdict
    output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    extension_report = output.with_name('extensions-qualification.json')
    started = time.monotonic()
    try:
        extension_report.unlink(missing_ok=True)
        verify(extension_report, capture_timeout)
        verdict['status'] = 'passed'
        report['status'] = smoke_status
    except BaseException as error:
        report['status'] = verdict['status'] = 'failed'
        verdict['exceptionKind'] = type(error).__name__
        raise
    finally:
        verdict['elapsedSeconds'] = round(time.monotonic() - started, 3)
        if audits.sessions:
            verdict['audit'] = audits.sessions[-1]
            if audits.ledger.is_file():
                verdict['auditLedgerSha256'] = digest(audits.ledger)
            report['failedAudits'] = [*report['failedAudits'], *audits.failed]
        if extension_report.is_file():
            report['extensionsQualificationSha256'] = digest(extension_report)
        output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')


def qualify_session_holder(report, output, runtime, env):
    """Check that the installed Studio and the public terminal client never write to one session together.

    This phase runs without the Linux tracer. The client proves who it is within 75 ms, and a traced process
    can miss that. A failure is only recorded here, so that the extension evidence is still collected.
    """
    directory = output.parent / 'permission'
    directory.mkdir(parents=True, exist_ok=True)
    verdict = directory / 'session-holder.json'
    verdict.unlink(missing_ok=True)
    probe = Path(__file__).parents[1] / 'host-release/probes/sessionHolder.mjs'
    failure = {}
    try:
        subprocess.run(['node', '--import', 'tsx', str(probe), '--python', str(venv_path(runtime, 'native')),
                        '--output', str(directory)], check=True, cwd=ROOT, env=env, timeout=SESSION_HOLDER_TIMEOUT)
    except (subprocess.SubprocessError, OSError) as error:
        failure = dict(status='failed', exceptionKind=type(error).__name__)
    saved = json.loads(verdict.read_text(encoding='utf-8')) if verdict.is_file() else dict(status='failed')
    report['sessionHolder'] = {**saved, **failure}
    if report['sessionHolder']['status'] != 'passed':
        report['status'] = 'failed'


def assert_windows_install_unused():
    # Refuse an existing real installation or running desktop before NSIS
    # can change its per-user registration or request another app's exit.
    import winreg
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (0, winreg.KEY_WOW64_32KEY):
            try:
                key = winreg.OpenKey(hive, r'Software\Microsoft\Windows\CurrentVersion\Uninstall', 0, winreg.KEY_READ | view)
            except OSError:
                continue
            with key:
                for index in range(winreg.QueryInfoKey(key)[0]):
                    try:
                        with winreg.OpenKey(key, winreg.EnumKey(key, index)) as entry:
                            if str(winreg.QueryValueEx(entry, 'DisplayName')[0]).lower().casefold().startswith('aelix studio'):
                                raise ValueError('Refusing to replace an existing Aelix Studio installation')
                    except OSError:
                        continue
    if windows_protocol_command() is not None:
        raise ValueError('Refusing to replace an existing Studio protocol registration')
    processes = subprocess.check_output(['tasklist', '/FI', 'IMAGENAME eq Aelix Studio.exe', '/FO', 'CSV', '/NH'])
    if b'aelix studio.exe' in processes.lower():
        raise ValueError('Refusing to interrupt an existing Aelix Studio process')


def qualify_windows_copy_failure(artifact, directory, report_path):
    """Force an owned locked-file failure, remove it, then permit normal retry."""
    import ctypes
    from ctypes import wintypes
    assert_windows_install_unused()
    app = directory / 'Aelix Studio'
    relative = ('resources/bundled-aioncore/win32-x64/managed-resources/node/'
                'node-v24.11.0-win-x64/node_modules/npm/node_modules/'
                'validate-npm-package-license/node_modules/spdx-expression-parse/package.json')
    blocked = long_path(app / relative)
    blocked.parent.mkdir(parents=True)
    blocked.write_bytes(b'owned installer copy failure probe')
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                  wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    handle = kernel.CreateFileW(str(blocked), 0x80000000, 0, None, 3, 0x80, None)
    if handle in (None, ctypes.c_void_p(-1).value):
        raise ctypes.WinError(ctypes.get_last_error())
    report = {'status': 'running', 'fault': 'owned_destination_file_locked', 'nativePatches': []}
    report_path.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    try:
        try:
            result = windows_installer(artifact, app, report_path.with_name('installer-progress.json'), 'copy-failure-probe', check=False)
            report['observedExitCode'] = result['exitCode']
        finally:
            kernel.CloseHandle(handle)
            if list(app.glob('*ninstall*.exe')):
                remove_install(app, 'nsis', None)
            elif app.exists():
                shutil.rmtree(long_path(app))
        report['ownedFailedAppRemoved'] = not app.exists()
        if result['exitCode'] != 1603 or not report['ownedFailedAppRemoved']:
            raise ValueError('Owned locked-file installer did not fail closed and clean up')
        # A second normal installation runs at this exact artifact/location.
        assert_windows_install_unused()
        report['status'] = 'passed'
    except BaseException:
        report['status'] = 'failed'
        raise
    finally:
        report_path.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')


def installed(artifact, directory, installer_receipt=None):
    """Return executable/payload/app/format after installing only the owned candidate."""
    if sys.platform == 'darwin':
        mount = directory / 'mount'
        mount.mkdir()
        subprocess.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', str(mount), str(artifact)],
                       check=True, stdout=subprocess.DEVNULL)
        app = directory / 'Aelix Studio.app'
        try:
            subprocess.run(['ditto', str(mount / 'Aelix Studio.app'), str(app)], check=True)
        finally:
            subprocess.run(['hdiutil', 'detach', str(mount)], check=True, stdout=subprocess.DEVNULL)
        verify_app_signature(app)
        return app / 'Contents/MacOS/Aelix Studio', app / 'Contents/Resources/studio-preview', app, 'dmg', None
    if sys.platform == 'win32':
        assert_windows_install_unused()
        app = directory / 'Aelix Studio'
        windows_installer(artifact, app, installer_receipt or directory / 'installer-progress.json', 'clean-install')
        return app / 'Aelix Studio.exe', long_path(app / 'resources/studio-preview'), app, 'nsis', None
    package = subprocess.check_output(['dpkg-deb', '--field', str(artifact), 'Package'], text=True).strip()
    if not re.fullmatch(r'[a-z0-9][a-z0-9+.-]*', package):
        raise ValueError('Invalid Debian package identity')
    existing = subprocess.run(['dpkg-query', '-W', package], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if existing.returncode == 0:
        raise ValueError('Refusing to replace an existing desktop package')
    subprocess.run(['sudo', '-n', 'apt-get', 'install', '-y', str(artifact)], check=True, timeout=300)
    files = subprocess.check_output(['dpkg', '-L', package], text=True).splitlines()
    manifests = [Path(file) for file in files if file.endswith('/resources/studio-preview/manifest.json')]
    if len(manifests) != 1:
        subprocess.run(['sudo', '-n', 'apt-get', 'remove', '-y', package], check=True, timeout=120)
        raise ValueError('Installed Debian package has no unique runtime manifest')
    payload = manifests[0].parent
    app = payload.parent.parent
    executable = app / 'aelix-studio'
    return executable, payload, app, 'deb', package


def windows_protocol_command():
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\aelix-studio\shell\open\command') as key:
            return winreg.QueryValueEx(key, '')[0]
    except FileNotFoundError:
        return None


def qualify_installed_identity(executable, app, kind, package):
    if kind == 'dmg':
        with (app / 'Contents/Info.plist').open('rb') as stream:
            info = plistlib.load(stream)
        schemes = [scheme for entry in info['CFBundleURLTypes'] for scheme in entry['CFBundleURLSchemes']]
        if (info['CFBundleIdentifier'] != 'ai.aelix.studio' or info['CFBundleExecutable'] != executable.name
                or info['CFBundleDisplayName'] != 'Aelix Studio' or schemes != ['aelix-studio']):
            raise ValueError('Unexpected macOS bundle identity')
        # macOS tells the app the language of the user only if the bundle names it, and English otherwise.
        # electron-builder.yml says why Persian is missing.
        config = json.loads((ROOT / 'packages/desktop/src/common/config/i18n-config.json').read_text(encoding='utf-8'))
        languages = {name for name in config['supportedLanguages'] if name != 'fa-IR'}
        regional = {'zh-CN', 'zh-TW', 'pt-BR'}
        if (sorted(info.get('CFBundleLocalizations', []))
                != sorted(name.replace('-', '_') if name in regional else name[:2] for name in languages)):
            raise ValueError('The macOS bundle does not name the languages of the app')
        icon = info['CFBundleIconFile']
        if not icon.endswith('.icns'):
            icon += '.icns'
        if not (app / 'Contents/Resources' / icon).is_file():
            raise ValueError('Studio macOS bundle icon is missing')
    elif kind == 'nsis':
        if windows_protocol_command() != f'"{executable}" "%1"':
            raise ValueError('Unexpected Windows Studio protocol registration')
        metadata = subprocess.check_output(
            ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
             '(Get-Item -LiteralPath $env:STUDIO_IDENTITY_EXE).VersionInfo.ProductName'],
            env=dict(os.environ, STUDIO_IDENTITY_EXE=str(executable)), text=True, timeout=30).strip()
        if metadata != 'Aelix Studio':
            raise ValueError('Unexpected Windows executable product name')
    else:
        files = subprocess.check_output(['dpkg', '-L', package], text=True).splitlines()
        entry_path = '/usr/share/applications/aelix-studio.desktop'
        if package != 'aelix-studio' or entry_path not in files:
            raise ValueError('Unexpected Studio Debian package identity')
        entry = Path(entry_path).read_text(encoding='utf-8').splitlines()
        if not {'Name=Aelix Studio', 'Icon=aelix-studio', 'MimeType=x-scheme-handler/aelix-studio;'}.issubset(entry):
            raise ValueError('Unexpected Studio Linux desktop metadata')
        if not any(item.endswith('/apps/aelix-studio.png') for item in files):
            raise ValueError('Studio Linux desktop icon is missing')
    return {'productName': 'Aelix Studio', 'protocol': 'aelix-studio'}


def qualify_license_files(app, resources):
    """The installed app must carry the npm notices and the licenses of Studio, Electron, Chromium and Python's libraries."""
    electron = resources if sys.platform == 'darwin' else app
    files = [resources / name for name in ('LICENSE', 'NOTICE', 'LICENSE.python.txt', 'THIRD-PARTY-NOTICES.txt')]
    files += [electron / name for name in ('LICENSE.electron.txt', 'LICENSES.chromium.html')]
    missing = [file.name for file in files if not file.is_file() or not file.stat().st_size]
    if missing:
        raise ValueError('Installed license files are missing: ' + ', '.join(missing))
    notices = (resources / 'THIRD-PARTY-NOTICES.txt').read_text(encoding='utf-8')
    # Code of Vite itself is only inside the bundles, the browser MCP only comes with the MCP servers,
    # and better-sqlite3 is only copied with the app.
    unnamed = [name for name in ('vite', 'chrome-devtools-mcp', 'better-sqlite3') if f'\n{name} ' not in notices]
    if unnamed:
        raise ValueError('Installed notices do not name: ' + ', '.join(unnamed))


def qualify_native_files(app, target, artifact):
    """Every installed program must find its libraries on the oldest promised system, not only on this build machine."""
    declared = ''
    if target.startswith('linux-'):
        declared = subprocess.check_output(['dpkg-deb', '--field', str(artifact), 'Depends'], text=True).strip()
    subprocess.run(['node', str(ROOT / 'packages/shared-scripts/src/native-dependencies.js'), str(app), target, declared],
                   check=True, timeout=300)


def qualify_without_berkeley_db(app, python):
    """No installed Linux binary may contain Berkeley DB, and dbm must work without it."""
    for file in app.rglob('*'):
        if file.is_symlink() or not file.is_file():
            continue
        with file.open('rb') as stream:
            # CPython names Berkeley DB in two text files of its own, so only binaries count.
            if stream.read(4) == b'\x7fELF' and b'Berkeley DB' in stream.read():
                raise ValueError('Installed binary contains Berkeley DB: ' + file.name)
    probe = 'import dbm,sys\nwith dbm.open(sys.argv[1], "c") as store: store[b"key"] = b"value"\nprint(type(store).__module__)'
    with tempfile.TemporaryDirectory() as directory:
        fallback = subprocess.check_output([str(python), '-I', '-S', '-B', '-c', probe, str(Path(directory) / 'store')],
                                           text=True, timeout=30).strip()
    if fallback != 'dbm.dumb':
        raise ValueError('Installed dbm does not use its Python fallback: ' + fallback)


def remove_install(app, kind, package):
    if kind == 'nsis':
        uninstallers = list(app.glob('*ninstall*.exe'))
        if len(uninstallers) != 1:
            raise ValueError('Owned NSIS uninstaller is missing')
        subprocess.run('"' + str(uninstallers[0]) + '" /S _?=' + str(app),
                       check=True, timeout=120, shell=False)
    if package:
        subprocess.run(['sudo', '-n', 'apt-get', 'remove', '-y', package], check=True, timeout=120)
    elif app.exists():
        shutil.rmtree(long_path(app))


def installed_runtime_probe(payload):
    """Build the program passed to the bundled Python helper on every target."""
    return textwrap.dedent("""
    import os,sys,json
    from pathlib import Path
    import aelix_ai,aelix_coding_agent
    def owned(value):
        value=str(Path(value).resolve())
        if sys.platform=='win32' and not value.startswith('\\\\\\\\?\\\\'):
            value='\\\\\\\\?\\\\UNC\\\\'+value[2:] if value.startswith('\\\\\\\\') else '\\\\\\\\?\\\\'+value
        return Path(value)
    root=owned(ROOT_VALUE)
    assert owned(sys.executable).is_relative_to(root)
    assert all(owned(module.__file__).is_relative_to(root) for module in (aelix_ai,aelix_coding_agent))
    assert sys.flags.isolated and sys.flags.no_site and sys.flags.no_user_site
    if sys.platform=='win32':
        import win32api,pywintypes
        assert all(owned(module.__file__).is_relative_to(root) for module in (win32api,pywintypes))
    print(json.dumps(dict(bundled=True,isolated=True)))
    """).replace('ROOT_VALUE', repr(str(payload)))


def main(args):
    runtime = Path(args.runtime).resolve()
    output = Path(args.output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({'status': 'running'}) + '\n', encoding='utf-8')
    # Clear only the extension receipts this run can upload, even if their phase
    # is never reached. The existing smoke uses its own report names.
    output.with_name('extensions-qualification.json').unlink(missing_ok=True)
    extension_audits = output.parent / 'permission'
    (extension_audits / 'outbound-extensions-sessions.json').unlink(missing_ok=True)
    for stem in ('outbound-extensions', 'outbound-app-extensions'):
        for suffix in ('.json', '.capture-1.json', '.capture-2.json'):
            (extension_audits / (stem + suffix)).unlink(missing_ok=True)
    installer_receipt = output.with_name('installer-progress.json')
    if sys.platform == 'win32':
        installer_receipt.write_text(json.dumps({'attempts': []}) + '\n', encoding='utf-8')
    if sys.platform == 'linux' and os.geteuid() == 0:
        raise ValueError('Run the GUI qualifier as an unprivileged user')
    artifact = args.artifact or args.dmg
    if artifact:
        artifact = Path(artifact).resolve()
    else:
        suffix = { 'darwin': '*.dmg', 'win32': '*.exe', 'linux': '*.deb' }[sys.platform]
        matches = [p for p in Path(args.artifacts).resolve().glob(suffix) if 'uninstall' not in p.name.lower()]
        if len(matches) != 1:
            raise ValueError('Expected one current-host installer artifact')
        artifact = matches[0]
    with tempfile.TemporaryDirectory(prefix='Studio Provider 한글-') as temporary, guard_studio_home(roots=[temporary]):
        directory = Path(temporary).resolve()
        copy_failure_report = output.with_name('installer-copy-failure.json')
        if sys.platform == 'win32':
            qualify_windows_copy_failure(artifact, directory, copy_failure_report)
        executable, payload, app, kind, package = installed(artifact, directory, installer_receipt)
        audits = None
        report = None
        try:
            if not executable.is_file():
                raise ValueError('Installer did not produce its expected executable')
            installed_identity = qualify_installed_identity(executable, app, kind, package)
            qualify_license_files(app, payload.parent)
            manifest = json.loads((payload / 'manifest.json').read_text(encoding='utf-8'))
            target = host_target()
            if manifest['target'] != target or manifest['nativePatches']:
                raise ValueError('Unsupported installed runtime')
            qualify_native_files(app, target, artifact)
            prepared = json.loads((runtime / 'receipt.json').read_text(encoding='utf-8'))
            core = payload.parent / 'bundled-aioncore' / target / ('aelix-studio-host.exe' if sys.platform == 'win32' else 'aelix-studio-host')
            original_core = runtime / prepared['aioncoreBinary']
            installed_python = payload / ('python/python.exe' if sys.platform == 'win32' else 'python/bin/python3')
            if sys.platform == 'linux':
                qualify_without_berkeley_db(app, installed_python)
            audits = AuditedSessions(core, installed_python, output.parent / 'permission')
            identity = dict(expectedOriginalSha256=prepared['aioncoreBinarySha256'],
                            observedOriginalSha256=digest(original_core), installedSha256=digest(core),
                            original={}, installed={})
            identity_path = output.with_name('aioncore-identity.json')
            identity_path.write_text(json.dumps(identity, indent=2) + '\n', encoding='utf-8')
            if identity['observedOriginalSha256'] != identity['expectedOriginalSha256']:
                raise ValueError('Qualified original AionCore artifact bytes changed')
            identity['originalCodeSha256'] = host_identity(original_core, identity['original'])
            identity['installedCodeSha256'] = host_identity(core, identity['installed'])
            identity_path.write_text(json.dumps(identity, indent=2) + '\n', encoding='utf-8')
            if identity['originalCodeSha256'] != identity['installedCodeSha256']:
                raise ValueError('Installed AionCore code differs from the declared artifact')
            checked = 0
            for spec in manifest['native']['wheels']:
                wheel = runtime / 'wheels' / spec['filename']
                if digest(wheel) != spec['sha256']:
                    raise ValueError('Original public artifact changed')
                with zipfile.ZipFile(wheel) as archive:
                    for member in archive.infolist():
                        if member.is_dir() or member.filename.endswith('.dist-info/RECORD'):
                            continue
                        if (payload / 'native-site' / member.filename).read_bytes() != archive.read(member):
                            raise ValueError('Installed native wheel member changed')
                        checked += 1
            probe_payload = payload
            if sys.platform == 'linux':
                probe_payload = directory / 'relocated runtime 한글'
                shutil.copytree(payload, probe_payload, symlinks=True)
            python = probe_payload / ('python/python.exe' if sys.platform == 'win32' else 'python/bin/python3')
            loader = probe_payload / 'launch.py'
            isolated = [str(python), '-I', '-S', '-B', '-X', 'utf8', str(loader)]
            wrapper = []
            if sys.platform == 'darwin':
                base = subprocess.check_output([str(venv_path(runtime, 'native')), '-I', '-B', '-c',
                                                'import sys;print(sys.base_prefix)'], text=True).strip()
                blocked = [str(runtime), str(ROOT / 'packages'), str(ROOT / 'scripts'), str(ROOT / 'out'), base]
                profile = '(version 1) (allow default) ' + ''.join(
                    '(deny file-read* (subpath ' + json.dumps(path) + ')) ' for path in blocked)
                wrapper = ['/usr/bin/sandbox-exec', '-p', profile]
            system_path = (os.environ.get('SystemRoot', os.environ.get('SYSTEMROOT', r'C:\Windows')) + r'\System32;'
                           + os.environ.get('SystemRoot', os.environ.get('SYSTEMROOT', r'C:\Windows'))
                           if sys.platform == 'win32' else '/usr/bin:/bin')
            environment = isolated_environment(directory, dict(os.environ, PATH=system_path, PYTHONDONTWRITEBYTECODE='1'))
            probe_code = installed_runtime_probe(probe_payload)
            probe = subprocess.check_output([*wrapper, *isolated, 'helper', '-c', probe_code],
                                            env=environment, text=True, encoding='utf-8', timeout=30)
            if not json.loads(probe)['bundled']:
                raise ValueError('Installed Python escaped its bundle')
            # Version qualification uses the actual installed executable, just
            # like the GUI/helper. The preceding import probe still exercises relocation.
            installed_prefix = [str(installed_python), '-I', '-S', '-B', '-X', 'utf8', str(payload / 'launch.py')]
            audits.run('acp-version', [*wrapper, *installed_prefix, 'acp', '--version'], env=environment,
                       required=(installed_python,), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
            # Verify the installed source bundle before GUI startup, then check
            # that its PE/ELF/Mach-O loader works with the same system-only PATH.
            # This uses test-driver Node; the installed app still resolves itself.
            preflight_path = output.with_name('host-preflight.json')
            preflight = {'bundleVerify': {'status': 'running'}}
            def save_preflight():
                preflight_path.write_text(json.dumps(preflight, indent=2) + '\n', encoding='utf-8')
            def failed_preflight(stage, error):
                details = {'status': 'failed', 'exceptionKind': type(error).__name__,
                           'timeout': isinstance(error, subprocess.TimeoutExpired)}
                for name in ('returncode', 'errno', 'winerror'):
                    value = getattr(error, name, None)
                    if isinstance(value, int):
                        details[name] = value
                preflight[stage] = details
                save_preflight()
            save_preflight()
            try:

                subprocess.run(['node', '-e', BUNDLE_VERIFIER,
                                str(ROOT / 'packages/shared-scripts/src/default-host.js'), str(core.parent), target,
                                str(output.with_name('inventory-diff.json'))],
                               check=True, cwd=ROOT, timeout=120)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
                failed_preflight('bundleVerify', error)
                raise
            preflight['bundleVerify'] = {'status': 'passed'}
            preflight['hostVersion'] = {'status': 'running'}
            save_preflight()
            try:
                version = audits.run('core-version', [str(core), '--version'], env=environment,
                                     required=(core,), capture_output=True, timeout=60)
            except (subprocess.SubprocessError, OSError, RuntimeError) as error:
                failed_preflight('hostVersion', error)
                raise
            preflight['hostVersion'] = {'status': 'passed' if version.returncode == 0 else 'failed',
                                        'exitCode': version.returncode, 'timeout': False}
            save_preflight()
            if version.returncode:
                raise ValueError('Installed host loader/version check failed: exit ' + str(version.returncode))
            environment['PROVIDER_APP_EXECUTABLE'] = str(executable)
            # The qualifier itself uses development Node; the installed app receives a
            # system-only PATH in providerHostSmoke and retains its Chromium sandbox.
            environment['PATH'] = os.environ['PATH']
            audits.run('provider', [str(venv_path(runtime, 'native')), '-B', str(Path(__file__).parents[1] / 'providerSmoke.py'),
                       '--runtime', str(runtime), '--helper-runtime', str(payload)],
                       required=(core, installed_python), env=environment, defer_failure=True,
                       timeout=provider_capture_timeout(target))
            permission_output = output.parent / 'permission/qualification.json'
            permission_output.parent.mkdir(parents=True, exist_ok=True)
            permission_command = [str(venv_path(runtime, 'native')), '-B', str(Path(__file__).parents[1] / 'host-release/smoke.py'),
                                  '--runtime', str(runtime), '--payload', str(payload), '--report', str(permission_output)]
            # Complete independent functional evidence, retaining every failed
            # audit. The final receipt and process still fail if any audit fails.
            audits.run('permission', permission_command, required=(core, installed_python), env=environment,
                       timeout=permission_capture_timeout(target), defer_failure=True)
            if sys.platform == 'linux':
                audits.positive_controls(environment, defer_failure=True)
            permission = json.loads(permission_output.read_text(encoding='utf-8'))
            if permission['status'] != 'passed' or not permission['installer'] or permission['defaultHostOverride']:
                raise ValueError('Installed default host permission acceptance failed')
            report = dict(status='failed' if audits.failed else 'passed', failedAudits=audits.failed, target=target,
                          permissionChecks=permission['checksPassed'], permissionReportSha256=digest(permission_output),
                          auditedSessions=audits.sessions, outboundControls=audits.controls,
                          **audits.recapture_summary(),
                          installedIdentity=installed_identity, artifactKind=kind, artifactSha256=digest(artifact),
                          artifactBytes=artifact.stat().st_size, qualifierSha256=digest(Path(__file__)),
                          installedRuntimeManifestSha256=digest(payload / 'manifest.json'),
                          installedAioncoreSha256=digest(core),
                          aioncoreCodeIdentityMatched=True, originalAioncoreSha256=prepared['aioncoreBinarySha256'],
                          aioncoreIdentity=identity,
                          unicodeAndSpaceInstallPath=sys.platform != 'linux', unicodeAndSpaceRuntimeRelocation=True,
                          unicodeAndSpaceUserState=True,
                          adHocSignatureVerified=kind == 'dmg' and not release_signing_required(),
                          developerId=kind == 'dmg' and release_signing_required(),
                          notarized=kind == 'dmg' and release_signing_required(),
                          installedNativeWheelMembers=checked, nativePatches=[],
                          standaloneRuntimeSourceDenied=sys.platform == 'darwin', standaloneIsolatedOwnedImports=True,
                          systemNodePythonNotUsedByRuntime=True, guiRestrictedPath=True,
                          installedUi=json.loads((ROOT / '.local/studio-provider/host.json').read_text(encoding='utf-8')),
                          installerCopyFailureRecovery=(json.loads(copy_failure_report.read_text()) if sys.platform == 'win32' else None),
                          installerCopyHookSha256=(digest(Path(__file__).with_name('windowsInstaller.nsh')) if sys.platform == 'win32' else None),
                          windowsInstaller=(json.loads(installer_receipt.read_text(encoding='utf-8')) if sys.platform == 'win32' else None),
                          cleanOSAccount=False, crossVersionUpgrade=False)
            if sys.platform == 'linux':
                report.update(outboundScope='host-and-installed-native-process-trees',
                              auditedSessionsSha256=digest(permission_output.with_name('outbound-sessions.json')),
                              outboundGateSha256=digest(permission_output.with_name('outbound.json')),
                              wholeAppOutboundSha256=digest(permission_output.with_name('outbound-app.json')),
                              hostNativeExternalAttempts=sum(item['externalAttempts'] for item in audits.sessions),
                              hostNativeUnparsedRecords=sum(item['unparsedRecords'] for item in audits.sessions),
                              hostNativeClassificationErrors=sum(item['classificationErrors'] for item in audits.sessions),
                              wholeAppExternalAttempts=sum(item['wholeAppExternalAttempts'] for item in audits.sessions),
                              wholeAppUnparsedRecords=sum(item['wholeAppUnparsedRecords'] for item in audits.sessions))
            if kind == 'dmg':
                report.update(dmgSha256=report['artifactSha256'], dmgBytes=report['artifactBytes'], mountedDmgCopy=True)
            qualify_session_holder(report, output, runtime, environment)
            extensions = AuditedSessions(core, installed_python, audits.directory,
                                         ledger='outbound-extensions-sessions.json')
            record_extension_qualification(
                report, output, extensions,
                lambda receipt, timeout: qualify_extensions(
                    extensions, environment, payload, app, kind, installed_python, receipt, capture_timeout=timeout),
                signature=kind == 'dmg')
        finally:
            try:
                remove_install(app, kind, package)
                if kind == 'nsis' and windows_protocol_command() is not None:
                    if report is not None:
                        report['status'] = 'failed'
                    raise ValueError('Uninstall left the Studio protocol registered')
            finally:
                if report is not None:
                    report['ownedTestAppRemoved'] = not app.exists()
                    if not report['ownedTestAppRemoved']:
                        report['status'] = 'failed'
                    output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
                elif audits is not None:
                    preserve_recapture_failure(output, audits, target)
        if not report['ownedTestAppRemoved']:
            raise ValueError('Owned installer files remain after cleanup')
        if audits.failed:
            raise RuntimeError('Installed host/native outbound audit failed: ' + ', '.join(audits.failed))
        if report['sessionHolder']['status'] != 'passed':
            raise RuntimeError('Installed Studio and the terminal client did not keep one writer per session')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--artifact')
    parser.add_argument('--dmg')
    parser.add_argument('--artifacts', default=str(ROOT / '.local/provider-installer/artifacts'))
    parser.add_argument('--output', default=str(ROOT / '.local/provider-installer/acceptance.json'))
    args = parser.parse_args()
    try:
        main(args)
    except BaseException:
        output = Path(args.output).resolve()
        write_failure_receipt(output)
        raise
