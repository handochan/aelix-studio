"""Relocatable host entrypoints for the unchanged public Preview wheels."""
from pathlib import Path
import os
import sys

# Child interpreters do not inherit -B. Keep every descendant out of the bundle.
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
sys.dont_write_bytecode = True

# The Studio extension helper's state directory (Studio #32, D04 ADR 5.1). When it names a
# current generation bound to this bundle, new conversations load the extensions installed there.
EXTENSION_STATE = 'AELIX_STUDIO_EXTENSION_STATE'
_LEASES = []


def _path_key(value):
    """Node and Python can spell the same Windows path with different case or a long-path prefix."""
    key = os.path.normcase(str(value))
    if os.name == 'nt':
        if key.startswith('\\\\?\\unc\\'):
            return '\\\\' + key[8:]
        if key.startswith('\\\\?\\'):
            return key[4:]
    return key


def _lease_file(file, flags):
    if os.name != 'nt':
        return os.open(file, flags, 0o600)
    # Windows' CRT open cannot share deletion, which would prevent publishing the
    # lock-held pending file by rename. CREATE_NEW still refuses any existing path.
    import ctypes
    from ctypes import wintypes
    import msvcrt
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    handle = create(str(file), 0xC0000000, 7, None, 1, 0x80, None)  # RW, share R/W/delete, CREATE_NEW, NORMAL
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_BINARY)
    except OSError:
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle(handle)
        raise


def _snapshot_path(lease):
    return lease.with_name(lease.name + '.snapshot.json')


def _release_lease(held):
    file, handle = held
    try:
        # Keep the lease name available to the collector if the sidecar
        # could not be removed here.
        _snapshot_path(file).unlink(missing_ok=True)
        file.unlink(missing_ok=True)
    except OSError:
        pass
    finally:
        os.close(handle)


def _studio_generation(bundle, state):
    """Site directory and extension arguments of the leased generation, or None.

    Follows the launcher contract of the helper (``store/lock.ts``): take the mutation lock,
    read the pointer in effect (``current.json``, else the copy kept from before the last
    switch), lock a lease on that generation for the life of this process, release the lock.
    A change holds the lock for as long as it installs; after a short wait the lease is taken
    without it and kept only if the generation is still one clean-up keeps (current or
    previous). That holds because clean-up runs under the lock after the change's switch, and
    a generation that left current/previous never comes back (D04 ADR 5.6).

    A lease is locked before it gets its name in ``leases/``: it is created as a pending file
    there, locked, then renamed. Clean-up removes only lease files it found unlocked, so a
    lease under its generation's name is never one it took for stale; if clean-up removed the
    pending file first, the rename fails and the lease is taken again. Anything unusable means
    the bundle alone, exactly as before extensions existed.
    """
    if not state or not os.path.isabs(state):
        return None
    import errno
    import json
    import re
    import secrets
    import time

    managed = None

    def managed_code():
        nonlocal managed
        if managed is None:
            from runpy import run_path
            managed = run_path(str(bundle / 'managedSnapshot.py'))
        return managed

    generation_name = re.compile(r'g[0-9]{8}-[0-9a-f]{4}')
    managed_id = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}')
    # What the adapter accepts as a module reference (``extension_reference`` at the ACP pin).
    module_reference = re.compile(r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?::[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?')
    nofollow = getattr(os, 'O_NOFOLLOW', 0)

    def own(path):
        return path.is_dir() and not path.is_symlink() and not (os.name == 'nt' and path.is_junction()) and _path_key(os.path.realpath(path)) == _path_key(path)

    def read_json(path):
        try:
            with open(path, 'rb') as handle:
                value = json.loads(handle.read(1 << 20))
            return value if isinstance(value, dict) else None
        except (OSError, ValueError):
            return None

    manifest = read_json(bundle / 'manifest.json') or {}
    version = str(manifest.get('python') or '')
    source = (manifest.get('native') or {}).get('sourceTag') or {}
    binding = {
        'bundle': _path_key(bundle),
        'target': manifest.get('target'),
        'pythonMinor': '.'.join(version.split('.')[:2]),
        'dependencyLockSha256': manifest.get('dependencyLockSha256'),
        'nativeCommit': source.get('commit'),
    }

    def record(root, generation):
        # A record the helper would not read does not count, so both agree on the generation in effect.
        directory = root / 'generations' / generation
        value = read_json(directory / 'generation.json') if own(directory) else None
        if not value or value.get('schema') != 'aelix.studio.extensions.generation/2':
            return None
        launch = value.get('launch')
        if value.get('generation') != generation or not isinstance(launch, dict):
            return None
        packs, modules = launch.get('packs'), launch.get('modules')
        if not isinstance(packs, bool) or not isinstance(modules, list):
            return None
        if not all(isinstance(module, str) and module_reference.fullmatch(module) for module in modules):
            return None
        if 'managed' in launch:
            try:
                managed_code()['validate_catalogue'](launch['managed'])
            except (ValueError, OSError, RuntimeError):
                return None
        return value

    def pointer_in_effect(root):
        for name in ('current.json', 'current.previous.json'):
            value = read_json(root / name)
            if not value or value.get('schema') != 'aelix.studio.extensions.current/1':
                continue
            current, previous, revision = value.get('generation'), value.get('previous'), value.get('revision')
            defaults = value.get('defaults', {})
            if not isinstance(current, str) or not generation_name.fullmatch(current):
                continue
            if previous is not None and not (isinstance(previous, str) and generation_name.fullmatch(previous)):
                continue
            if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
                continue
            if not isinstance(defaults, dict) or any(
                not managed_id.fullmatch(name) or type(enabled) is not bool for name, enabled in defaults.items()
            ):
                continue
            found = record(root, current)
            if found:
                return current, previous, found, defaults
        return None

    def acquire(handle, wait):
        deadline = time.monotonic() + wait
        while True:
            try:
                if os.name == 'nt':
                    import msvcrt
                    os.lseek(handle, 0, os.SEEK_SET)
                    msvcrt.locking(handle, msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES) or time.monotonic() >= deadline:
                    return False
                time.sleep(0.05)

    def lock(path, wait):
        try:
            if path.is_symlink():
                return None
            handle = os.open(path, os.O_RDWR | os.O_CREAT | nofollow, 0o600)
        except OSError:
            return None
        if acquire(handle, wait):
            return handle
        os.close(handle)
        return None

    def lease(leases, generation):
        token = f'{os.getpid()}-{secrets.token_hex(4)}'
        # A name clean-up maps to no generation; it is renamed only once it is locked.
        pending = leases / f'.pending.{token}'
        handle = _lease_file(pending, os.O_RDWR | os.O_CREAT | os.O_EXCL | nofollow)
        try:
            # The lease probe holds a lease it tests for an instant; wait that out.
            if acquire(handle, 1.0):
                final = leases / f'{generation}.{token}'
                os.rename(pending, final)
                if os.stat(final, follow_symlinks=False).st_ino == os.fstat(handle).st_ino:
                    return final, handle
                os.unlink(final)
        except OSError:
            pass
        try:
            os.unlink(pending)
        except OSError:
            pass
        os.close(handle)
        return None

    def arguments_of(root, generation, found, defaults, held):
        directory = root / 'generations' / generation
        lib = ('Lib',) if os.name == 'nt' else ('lib', f"python{binding['pythonMinor']}")
        site = directory.joinpath('venv', *lib, 'site-packages')
        packs, modules = found['launch']['packs'], found['launch']['modules']
        if not own(site) or (packs and not own(directory / 'packs')):
            return None
        if 'managed' in found['launch']:
            code = managed_code()
            value = code['snapshot'](generation, site, found['launch']['managed'], defaults)
            # The current Studio pin predates ACP's v1 input. It can still
            # launch the enabled entries using separate explicit references.
            if (bundle / 'adapter-site/aelix_acp/runtime/managed_extensions.py').is_file():
                sidecar = _snapshot_path(held[0])
                raw = code['encode'](value)
                descriptor = os.open(sidecar, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(descriptor, 'wb') as stream:
                    stream.write(raw)
                return str(site), ['--managed-extensions', str(sidecar)]
            extensions = [entry['reference'] for entry in value['extensions'] if entry['defaultEnabled']]
        else:
            extensions = [str(directory / 'packs')] * packs + modules
        return (str(site), [arg for extension in extensions for arg in ('--extension', extension)]) if extensions else None

    if binding['pythonMinor'] == '':
        return None
    root = Path(os.path.realpath(state))
    if not own(root) or not own(root / 'generations') or not own(root / 'leases'):
        return None
    if not (root / 'current.json').exists() and not (root / 'current.previous.json').exists():
        return None
    mutation = lock(root / 'lock', 2.0)
    try:
        for _attempt in range(3):
            chosen = pointer_in_effect(root)
            # A mismatched current generation stays on disk for reconciliation or reinstall.
            # It must not lend its paths or extension arguments to this adapter.
            saved = chosen[2].get('binding') if chosen else None
            if not isinstance(saved, dict) or dict(saved, bundle=_path_key(saved.get('bundle'))) != binding:
                return None
            held = lease(root / 'leases', chosen[0])
            if not held:
                continue
            again = pointer_in_effect(root)
            if again and chosen[0] in (again[0], again[1]):
                break
            _release_lease(held)
        else:
            return None
    finally:
        if mutation is not None:
            os.close(mutation)
    try:
        result = arguments_of(root, chosen[0], chosen[2], chosen[3], held)
    except BaseException:
        _release_lease(held)
        raise
    if result is None:
        _release_lease(held)
    else:
        _LEASES.append(held)
    return result


def _release_leases():
    """Give back the leases of this process when it ends normally; clean-up removes any left behind."""
    for held in _LEASES:
        _release_lease(held)
    _LEASES.clear()


root = Path(__file__).resolve().parent
if sys.platform == 'win32' and not str(root).startswith('\\\\?\\'):
    root = Path('\\\\?\\UNC\\' + str(root)[2:] if str(root).startswith('\\\\') else '\\\\?\\' + str(root))
mode, *arguments = sys.argv[1:]
site = root / ('adapter-site' if mode == 'acp' else 'native-site')
sys.path.insert(0, str(site))
_dll_handles = []
if sys.platform == 'win32' and mode != 'acp':
    # Only the declared, wheel-audited pywin32 bootstrap. Never execute arbitrary
    # .pth startup files or write system DLLs/registry via postinstall scripts.
    sys.path[:0] = [str(site / name) for name in ('win32', 'win32/lib', 'Pythonwin')]
    _dll_handles.append(os.add_dll_directory(str(site / 'pywin32_system32')))
    import pywin32_bootstrap
if mode == 'windows-child' and sys.platform == 'win32':
    import secrets
    import subprocess
    import win32api
    import win32job

    # Join before creating the child: pip and descendants inherit the job at birth,
    # including when Node terminates this supervisor during process creation.
    # The bundled pywin32 requires a string. Each supervisor owns a distinct job.
    job = win32job.CreateJobObject(None, 'AelixStudioExtensions-' + secrets.token_hex(16))
    info_class = win32job.JobObjectExtendedLimitInformation
    limits = win32job.QueryInformationJobObject(job, info_class)
    limits['BasicLimitInformation']['LimitFlags'] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, info_class, limits)
    win32job.AssignProcessToJobObject(job, win32api.GetCurrentProcess())
    try:
        result = subprocess.call(arguments, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr)
    except OSError as error:
        print(f'[studio] could not start the helper child: {error}', file=sys.stderr, flush=True)
        result = 1
    # Keep the handle alive until process exit, including on the successful path.
    os._exit(result)
elif mode == 'helper':
    arguments = [arg for arg in arguments if arg not in ('-I', '-B')]
    if len(arguments) != 2 or arguments[0] != '-c':
        raise SystemExit('Unsupported helper invocation')
    exec(compile(arguments[1], '<studio-native-auth>', 'exec'), {'__name__': '__main__'})
elif mode == 'verify-managed':
    import json
    from runpy import run_path
    try:
        run_path(str(root / 'managedSnapshot.py'))['verify'](root, arguments[0], json.load(sys.stdin))
    except (ValueError, KeyError, IndexError, OSError, TypeError, RuntimeError) as error:
        print(json.dumps({'managedVerification': False, 'reason': str(error)}), flush=True)
        raise SystemExit(1)
    print(json.dumps({'managedVerification': True}), flush=True)
elif mode in ('native', 'native-generation'):
    if mode == 'native-generation':
        # The conversation form (D04 ADR 5.2): the generation's site-packages goes last, after
        # native-site and the standard library, so the bundle always wins a name.
        if not arguments or not os.path.isabs(arguments[0]):
            raise SystemExit('Unsupported runtime entrypoint')
        sys.path.append(arguments.pop(0))
    sys.argv = ['aelix', *arguments]
    from aelix_coding_agent.cli.entry import main_sync
    main_sync()
elif mode == 'acp':
    state = os.environ.pop(EXTENSION_STATE, '')
    if any(arg == '--aelix' or arg.startswith('--aelix=') for arg in arguments):
        prefix = []
    else:
        try:
            generation = _studio_generation(root, state)
        except Exception:  # noqa: BLE001 -- extensions must never keep a conversation from starting
            generation = None
            print('[studio] installed extensions were not loaded', file=sys.stderr)
        native = ['--aelix-arg=native'] if generation is None else [
            '--aelix-arg=native-generation', '--aelix-arg=' + generation[0]]
        prefix = ['--aelix', sys.executable, '--aelix-arg=-I', '--aelix-arg=-S', '--aelix-arg=-B',
                  '--aelix-arg=-Xutf8', '--aelix-arg=' + str(root / 'launch.py'), *native]
        if generation is not None:
            prefix += generation[1]
        if _LEASES:
            import atexit
            atexit.register(_release_leases)
    # Studio marks the launches of its own Aelix, and that agent may delegate to subagents (#216). Without the
    # option ACP starts native with --no-agents, whatever the user's native settings say.
    delegation = ['--enable-agents'] if os.environ.get('AELIX_ACP_STUDIO_MANAGED') == '1' else []
    # By default ACP ends every turn after ten minutes, with its commands and open questions counted in. An agent may
    # work longer, as in the terminal, and a person can press Stop. Twelve hours only free a scheduled chat that hangs.
    sys.argv = ['aelix-acp', *prefix, '--turn-timeout=43200', *delegation, *arguments]
    from aelix_acp.server import main
    main()
else:
    raise SystemExit('Unsupported runtime entrypoint')
