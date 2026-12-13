"""Scratch environment and real-home audit for Studio launch drivers."""
from contextlib import contextmanager
import os
from pathlib import Path
import stat
import sys

ALIASES = tuple(base + suffix for suffix in ('', '-dev', '-dev-2')
                for base in ('.aelix-studio', '.aelix-studio-config'))
LOG_TREES = tuple(Path('Library/Logs') / name for name in ('Aelix Studio', 'Aelix Studio-Dev', 'Aelix Studio-Dev-2'))
_real_home_failure = None


def account_home():
    if os.name == 'nt':
        import ctypes
        # The profile known folder comes from the user's token, independently of USERPROFILE.
        result = ctypes.create_unicode_buffer(260)
        if ctypes.windll.shell32.SHGetFolderPathW(None, 0x28, None, 0, result):
            raise RuntimeError('Could not resolve the Windows account profile')
        return Path(result.value).resolve(strict=True)
    import pwd
    return Path(pwd.getpwuid(os.getuid()).pw_dir).resolve(strict=True)


def isolated_environment(root, base, *, profile='studio', data='data', logs='logs'):
    scratch = Path(root).resolve(strict=True)
    real_home = account_home()
    protected = (*ALIASES, *LOG_TREES, 'Library/Application Support')
    if (not scratch.is_dir() or real_home.is_relative_to(scratch)
            or (sys.platform == 'darwin' and scratch.is_relative_to(real_home))
            or any(scratch.is_relative_to(real_home / entry) for entry in protected)):
        raise ValueError('Studio local run requires a writable scratch root away from the real Studio profile')

    def directory(relative):
        candidate = Path(os.path.abspath(scratch / relative))
        if candidate == scratch or not candidate.is_relative_to(scratch):
            raise ValueError(f'Studio local run path escapes scratch: {relative}')
        current = scratch
        for part in candidate.relative_to(scratch).parts:
            current /= part
            current.mkdir(exist_ok=True, mode=0o700)
            info = current.lstat()
            if (not stat.S_ISDIR(info.st_mode)
                    or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                raise ValueError(f'Studio local run path is not a plain directory: {current}')
        if not os.access(candidate, os.W_OK):
            raise ValueError(f'Studio local run directory is not writable: {candidate}')
        return str(candidate)

    home = directory('home')
    for name in ALIASES:
        alias = Path(home) / name
        if alias.is_symlink() and not alias.resolve().is_relative_to(scratch):
            raise ValueError(f'Studio scratch alias escapes its profile: {name}')
    for tree in LOG_TREES:
        directory(Path('home') / tree)
    for name in ('aionui', 'config'):
        directory(Path(profile) / name)
    overrides = dict(HOME=home, USERPROFILE=home, CFFIXED_USER_HOME=home,
                     XDG_CONFIG_HOME=directory('home/config'), XDG_DATA_HOME=directory('home/data'),
                     XDG_CACHE_HOME=directory('home/cache'), XDG_STATE_HOME=directory('home/state'),
                     APPDATA=directory('home/appdata'), LOCALAPPDATA=directory('home/localappdata'),
                     AIONUI_E2E_USER_DATA_DIR=directory(profile), AIONUI_DATA_DIR=directory(data),
                     AIONUI_LOG_DIR=directory(logs), PYTHONPYCACHEPREFIX=directory('pycache'))
    if os.name == 'nt':
        overrides['HOMEDRIVE'], overrides['HOMEPATH'] = os.path.splitdrive(home)
    return {**{key: value for key, value in base.items() if key.upper() not in overrides}, **overrides}


def snapshot_studio_home(home):
    snapshot = {}

    def visit(relative, recurse):
        path = home / relative
        try:
            info = path.lstat()
        except FileNotFoundError:
            return
        link = os.readlink(path) if stat.S_ISLNK(info.st_mode) else None
        snapshot[str(relative)] = (info.st_mode, info.st_ino, info.st_size, info.st_mtime_ns, link)
        if recurse and stat.S_ISDIR(info.st_mode) and not (
                getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            for item in sorted(path.iterdir()):
                visit(relative / item.name, True)

    for alias in ALIASES:
        visit(Path(alias), False)
    for tree in LOG_TREES:
        visit(tree, True)
    return snapshot


@contextmanager
def guard_studio_home(*, home=None, ci=None):
    global _real_home_failure
    if (os.environ.get('CI') if ci is None else ci) in ('1', 'true'):
        yield
        return
    if home is None and _real_home_failure is not None:
        raise _real_home_failure
    watched = account_home() if home is None else Path(home)
    before = snapshot_studio_home(watched)
    try:
        yield
    finally:
        after = snapshot_studio_home(watched)
        changed = sorted(name for name in before.keys() | after.keys() if before.get(name) != after.get(name))
        if changed:
            error = RuntimeError('Studio local run changed real-home state. Stop launching Studio. Changed paths: '
                                 + ', '.join(changed))
            if home is None:
                _real_home_failure = error
            raise error
