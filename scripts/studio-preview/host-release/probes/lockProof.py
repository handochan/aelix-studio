"""Ask native who holds a session, one level below the product, which reports every failure as "unknown".

Run with the prepared public native Python: lockProof.py <session file>. Native names a holder only if it trusts every
folder above the session and above its own lock records (aelix-ai ADR-0316). So this also lists the folders that native
refuses, with their kind and mode. The output has no path and no account name, because it goes into public receipts.
"""
import json
import os
from pathlib import Path
import pwd
import stat
import sys
import time

from aelix_agent_core.session import _lock_proof as proof
from aelix_agent_core.session.session_lock import SessionWriterLock


def refused_mode(store, folder):
    """The mode of a folder that native refuses, as `ls` shows it with "+" for an access list, or None."""
    mode = stat.filemode(folder.lstat().st_mode)
    try:
        descriptor = os.open(folder, store._DIRECTORY)
    except OSError:
        return mode
    try:
        store._check_dir(descriptor)
        return None
    except OSError:
        return mode if store._acl_safe(descriptor) else mode + '+'
    finally:
        os.close(descriptor)


def refused_folders(store, lock):
    account = Path(pwd.getpwuid(os.geteuid()).pw_dir)
    records = store._cache_base() / store._STORE
    home = Path.home().resolve()

    def kind(folder):
        if folder == account:
            return 'account home'
        if account in folder.parents:
            return 'lock records' if folder == records else 'account cache'
        if folder == home:
            return 'test home'
        return 'session folder' if home in folder.parents else 'system'

    folders = dict.fromkeys([*reversed(Path(lock).parents), *reversed(records.parents), records])
    modes = {folder: refused_mode(store, folder) for folder in folders if os.path.lexists(folder)}
    return [dict(kind=kind(folder), mode=mode) for folder, mode in modes.items() if mode]


def main(session):
    lock = SessionWriterLock(session).lock_path
    # Only this process waits longer. The client that has to prove itself keeps its own limit.
    limit, proof._SOCKET_BUDGET = proof._SOCKET_BUDGET, 10
    started = time.monotonic()
    try:
        holder, reason = proof._verify(lock), None
    except Exception as error:  # noqa: BLE001 - native treats every failure as an unknown holder
        holder, reason = 'unknown', getattr(error, 'strerror', None) or str(error)
    milliseconds = round((time.monotonic() - started) * 1000, 1)
    print(json.dumps(dict(holder=holder, reason=reason, milliseconds=milliseconds, limitMilliseconds=limit * 1000,
                          refusedFolders=refused_folders(proof._store, lock))))


if __name__ == '__main__':
    main(sys.argv[1])
