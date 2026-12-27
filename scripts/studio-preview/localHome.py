"""Scratch environment and real-home audit for Studio launch drivers.

Mirrors scripts/local-run/studioHome.mjs and isolation.mjs; keep the rules in step. Only runIsolated's
suspect profiles have no counterpart here: these drivers start Studio in E2E mode or a host with
explicit directories, so a real log that they wrote would name the scratch root.
"""
from contextlib import contextmanager
import datetime
import os
from pathlib import Path
import re
import stat
import sys

NAMES = ('Aelix Studio', 'Aelix Studio-Dev', 'Aelix Studio-Dev-2')
ALIASES = tuple(base + suffix for suffix in ('', '-dev', '-dev-2')
                for base in ('.aelix-studio', '.aelix-studio-config'))
# Electron log directories: macOS Library/Logs and the Linux profile's logs.
LOG_TREES = tuple(tree for name in NAMES for tree in (Path('Library/Logs') / name, Path('.config') / name / 'logs'))
# Profile roots, compared by existence and type only.
PROFILE_ROOTS = tuple(root for name in NAMES
                      for root in (Path('Library/Application Support') / name, Path('.config') / name))
# Windows profiles come from SHGetFolderPath: protected, but not watched.
WINDOWS_PROFILES = tuple(Path('AppData/Roaming') / name for name in NAMES)
STUDIO_PATHS = (*map(Path, ALIASES), *LOG_TREES, *PROFILE_ROOTS, *WINDOWS_PROFILES)
TEST_OVERRIDES = ('AIONUI_E2E_USER_DATA_DIR', 'AIONUI_DATA_DIR', 'AIONUI_LOG_DIR')
# Studio writes <date>.log; its host adds <date>.aioncore.log and <date>.aionrs.log.
ROLLOVER_FILE = re.compile(r'(\d{4})/(\d{2})/(\d{2})/(\d{4})-(\d{2})-(\d{2})'
                           r'(?:\.(?:aioncore|aionrs))?(?:\.old)?\.log')
CACHE_FILE = re.compile(r'(.+?)\.[a-z]+-\d+(?:\.opt-\d+)?\.pyc', re.IGNORECASE)
MAX_LINK_HOPS = 40
_real_home_failure = None


class StudioHomeChanged(RuntimeError):
    """A local Studio run changed the real account home."""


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


def hosted_runner(environ=None):
    """Disposable GitHub-hosted runners are the only place where the account home belongs to the job."""
    env = os.environ if environ is None else environ
    return env.get('GITHUB_ACTIONS') == 'true' and env.get('RUNNER_ENVIRONMENT') == 'github-hosted'


def isolated_environment(root, base, *, profile='studio', data='data', logs='logs', overrides=True):
    scratch = Path(root).resolve(strict=True)
    real_home = account_home()
    protected = (*STUDIO_PATHS, Path('Library/Application Support'))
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
        info = _entry_info(alias)
        # resolve() follows the whole link chain, also for a dangling target.
        if info and info['type'] == 'symlink' and not alias.resolve().is_relative_to(scratch):
            raise ValueError(f'Studio scratch alias escapes its profile: {name}')
    for name in NAMES:
        directory(Path('home/Library/Logs') / name)
    overrides_env = dict(HOME=home, USERPROFILE=home, CFFIXED_USER_HOME=home,
                         XDG_CONFIG_HOME=directory('home/config'), XDG_DATA_HOME=directory('home/data'),
                         XDG_CACHE_HOME=directory('home/cache'), XDG_STATE_HOME=directory('home/state'),
                         APPDATA=directory('home/appdata'), LOCALAPPDATA=directory('home/localappdata'),
                         PYTHONPYCACHEPREFIX=directory('pycache'))
    if overrides:
        for name in ('aionui', 'config'):
            directory(Path(profile) / name)
        overrides_env.update(AIONUI_E2E_USER_DATA_DIR=directory(profile), AIONUI_DATA_DIR=directory(data),
                             AIONUI_LOG_DIR=directory(logs))
    if os.name == 'nt':
        overrides_env['HOMEDRIVE'], overrides_env['HOMEPATH'] = os.path.splitdrive(home)
    replaced = {*overrides_env, *TEST_OVERRIDES}
    return {**{key: value for key, value in base.items() if key.upper() not in replaced}, **overrides_env}


def environment_roots(env):
    """Scratch roots of an isolated child environment, whose HOME is always <root>/home."""
    return [Path(env['HOME']).parent] if env.get('HOME') else []


def _entry_type(info):
    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return 'symlink'
    if stat.S_ISDIR(info.st_mode):
        return 'directory'
    return 'file' if stat.S_ISREG(info.st_mode) else 'other'


def _entry_info(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    kind = _entry_type(info)
    if kind == 'symlink':
        return {'type': kind, 'target': os.readlink(path)}
    return {'type': kind, 'size': info.st_size} if kind == 'file' else {'type': kind}


def link_chain(path):
    """Follow a link chain hop by hop: each hop's target, then the final entry type."""
    chain, current = [], Path(path)
    for _ in range(MAX_LINK_HOPS + 1):
        try:
            info = current.lstat()
        except FileNotFoundError:
            return [*chain, 'missing']
        if _entry_type(info) != 'symlink':
            return [*chain, _entry_type(info)]
        target = os.readlink(current)
        chain.append('symlink:' + target)
        current = current.parent / target
    return [*chain, 'loop']


def _tree_entries(root):
    entries = {}

    def visit(relative):
        info = _entry_info(root.joinpath(*relative))
        if info is None:
            return
        entries['/'.join(relative)] = info
        if info['type'] == 'directory':
            for name in sorted(os.listdir(root.joinpath(*relative))):
                visit((*relative, name))

    visit(())
    return entries


def snapshot_studio_home(home, now=None):
    """Record aliases, profile roots and log trees. Log entries keep their type and size only."""
    home = Path(home)
    return {'takenAt': now or datetime.datetime.now(),
            'aliases': {alias: link_chain(home / alias) for alias in ALIASES},
            'roots': {root.as_posix(): _entry_info(home / root) for root in PROFILE_ROOTS},
            'trees': {tree.as_posix(): _tree_entries(home / tree) for tree in LOG_TREES}}


def _local_dates(start, end):
    first, last = sorted((start.date(), end.date()))
    dates = []
    while first <= last and len(dates) < 400:
        dates.append((f'{first.year:04}', f'{first.month:02}', f'{first.day:02}'))
        first += datetime.timedelta(days=1)
    return dates


def _rollover_entry(relative, info, dates):
    """The loggers' YYYY/MM/DD/YYYY-MM-DD[.aioncore|.aionrs][.old].log layout, dated within the run."""
    if info['type'] == 'directory':
        parts = relative.split('/')
        return len(parts) <= 3 and any('/'.join(date[:len(parts)]) == relative for date in dates)
    match = info['type'] == 'file' and ROLLOVER_FILE.fullmatch(relative)
    return bool(match) and match.groups()[:3] == match.groups()[3:] and match.groups()[:3] in dates


def scratch_markers(roots):
    """Spell scratch roots as the app may log them: resolved, through macOS /private, and JSON-escaped."""
    spellings = set()
    for root in filter(None, roots):
        variants = [os.path.abspath(root)]
        try:
            variants.append(str(Path(root).resolve(strict=True)))
        except OSError:
            pass
        for value in list(variants):
            if value.startswith('/private/'):
                variants.append(value[len('/private'):])
            elif value.startswith(('/var/', '/tmp/')):
                variants.append('/private' + value)
        for value in variants:
            spellings.add(value)
            if '\\' in value:
                spellings.add(value.replace('\\', '\\\\'))
    return [value.encode() for value in spellings if len(value) > 8]


def _contains_marker(path, start, end, markers):
    overlap = max(len(marker) for marker in markers) - 1
    with open(path, 'rb') as stream:
        stream.seek(start)
        carry, position = b'', start
        while position < end:
            chunk = stream.read(min(1 << 20, end - position))
            if not chunk:
                return False
            window = carry + chunk
            if any(marker in window for marker in markers):
                return True
            carry, position = window[-overlap:] if overlap else b'', position + len(chunk)
    return False


def compare_studio_home(before, after, home, roots=()):
    """Return (failures, reports). Unattributed growth of the account's own logs is only reported."""
    failures, reports = [], []
    for alias in ALIASES:
        if before['aliases'][alias] != after['aliases'][alias]:
            failures.append(f'{alias} changed')
    for root, info in before['roots'].items():
        if info != after['roots'].get(root):
            failures.append(f'{root} changed')
    markers = scratch_markers(roots)
    dates = _local_dates(before['takenAt'], after['takenAt'])

    def attribute(label, path, start, end):
        try:
            marked = bool(markers) and _contains_marker(path, start, end, markers)
        except OSError as error:
            failures.append(f'{label} could not be read ({error.strerror or error})')
            return
        if marked:
            failures.append(f"{label} contains this run's scratch path")
        else:
            reports.append(f'{label} gained {end - start} bytes')

    for tree, previous in before['trees'].items():
        current = after['trees'].get(tree, {})
        for relative, info in previous.items():
            label = '/'.join(filter(None, (tree, relative)))
            new = current.get(relative)
            if new is None:
                failures.append(f'{label} was removed')
            elif new['type'] != info['type'] or new.get('target') != info.get('target'):
                failures.append(f'{label} changed type')
            elif info['type'] == 'file' and new['size'] != info['size']:
                # A shrunken file was rewritten, so search all of it.
                start = info['size'] if new['size'] > info['size'] else 0
                attribute(label, Path(home, tree, *relative.split('/')), start, new['size'])
        for relative, info in current.items():
            if relative in previous:
                continue
            label = '/'.join(filter(None, (tree, relative)))
            if not _rollover_entry(relative, info, dates):
                failures.append(f"{label} is a new {info['type']}")
            elif info['type'] == 'file' and info['size']:
                attribute(label, Path(home, tree, *relative.split('/')), 0, info['size'])
    return failures, reports


@contextmanager
def guard_studio_home(*, home=None, roots=(), environ=None, now=None, log=None):
    """Compare the real home after the block, also when it raises. A failure on the account home sticks."""
    global _real_home_failure
    if hosted_runner(environ):
        yield
        return
    if home is None and _real_home_failure is not None:
        raise _real_home_failure
    clock = now or datetime.datetime.now
    watched = account_home() if home is None else Path(home)
    before = snapshot_studio_home(watched, clock())
    try:
        yield
    finally:
        failures, reports = compare_studio_home(before, snapshot_studio_home(watched, clock()), watched, roots)
        for report in reports:
            (log or (lambda message: print(message, file=sys.stderr, flush=True)))(
                f"[studio-home-guard] {report} without this run's scratch path (reported, not failed)")
        if failures:
            error = StudioHomeChanged('Studio local run changed real-home state. Stop launching Studio. '
                                      'Changed paths: ' + '; '.join(failures))
            if home is None:
                _real_home_failure = error
            raise error


def bytecode_for(prefix, roots):
    """Cache files under a PYTHONPYCACHEPREFIX whose source lies inside one of the roots.

    The prefix mirrors each source directory without its root or drive, and the source may have
    been imported through a link, so each candidate source is resolved before the containment check.
    """
    prefix = Path(prefix)
    if not prefix.is_dir():
        return []
    owners = [owner for root in roots for owner in (Path(os.path.abspath(root)), Path(root).resolve())]
    anchors = {Path(os.path.abspath(value)).anchor for value in (prefix, *roots)}
    found = []
    for cached in prefix.rglob('*.pyc'):
        match = CACHE_FILE.fullmatch(cached.name)
        mirrored = cached.parent.relative_to(prefix)
        for anchor in anchors:
            directory = Path(anchor, mirrored)
            candidates = [directory / (match.group(1) + '.py'), directory] if match else [directory]
            if any(candidate.is_relative_to(owner) or candidate.resolve().is_relative_to(owner)
                   for candidate in candidates for owner in owners):
                found.append(cached)
                break
    return sorted(found)
