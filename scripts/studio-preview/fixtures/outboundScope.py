"""Parse buffer-suppressed strace records and select complete descendant trees.

Executable paths are used privately to identify roots. Reports contain PID/comm
and network metadata, never argv, environment, payloads or executable paths.
"""
import ipaddress
from pathlib import Path, PurePosixPath
import re

NETWORK = {'connect', 'send', 'sendto', 'sendmsg', 'sendmmsg', 'write', 'writev', 'accept', 'accept4'}
UDP_META = {'socket', 'unshare'}
FD_META = {'close','close_range','mmap','mmap2','dup','dup2','dup3','fcntl'}
FORK = {'clone', 'clone3', 'fork', 'vfork'}
CLONE_CALL = re.compile(r'clone\((.*?)\)\s+=\s+(.+)')
CLONE_RESTART_NOTICE = '? ERESTARTNOINTR (To be restarted)'
CLONE_PID_RESULT = re.compile(r"([1-9][0-9]*)(?:<[^>]*>)?(?: /\* ([1-9][0-9]*) in strace's PID NS \*/)?")
CLONE_NAMED_ERROR = re.compile(r'-1 (E[A-Z0-9_]+) \([^()]+\)')
CLONE_NUMERIC_ERROR = re.compile(r'-1 \(errno ([1-9][0-9]{0,3})\)')
CLONE_TID_POINTER = re.compile(r', parent_tid=0x[0-9a-f]+(?=,|$)')
CLONE_TID_OUTPUT = re.compile(r", parent_tid=\[[0-9]+(?:<[^>]*>)?(?: /\* [1-9][0-9]* in strace's PID NS \*/)?\](?=,|$)")
SIGNAL_NOTICE = re.compile(r'--- (?:SIG[A-Z0-9_]+ \{.*\}|stopped by SIG[A-Z0-9_]+) ---')
SIGNALED_EXIT = re.compile(r'\+\+\+ killed by (SIG[A-Z0-9_]+)( \(core dumped\))? \+\+\+')
# Linux fatal defaults and canonical names from strace 7.3's generic signalent.h
# and signame(), used by the native x86_64 and aarch64 tracers.
CORE_DUMP_SIGNALS = {
    'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE',
    'SIGSEGV', 'SIGXCPU', 'SIGXFSZ', 'SIGSYS',
}
FATAL_SIGNALS = CORE_DUMP_SIGNALS | {
    'SIGHUP', 'SIGINT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGPIPE', 'SIGALRM',
    'SIGTERM', 'SIGSTKFLT', 'SIGVTALRM', 'SIGPROF', 'SIGIO', 'SIGPWR', 'SIGRTMIN',
} | {f'SIGRT_{offset}' for offset in range(1, 33)}
# Canonical strace 7.3 errnoent.h entries, with '-' marking unassigned numbers.
# The Python host's errno table can differ, including on macOS test runners.
STRACE_ERRNOS = {
    number: name
    for start, names in (
        (1, """
            EPERM ENOENT ESRCH EINTR EIO ENXIO E2BIG ENOEXEC EBADF ECHILD
            EAGAIN ENOMEM EACCES EFAULT ENOTBLK EBUSY EEXIST EXDEV ENODEV ENOTDIR
            EISDIR EINVAL ENFILE EMFILE ENOTTY ETXTBSY EFBIG ENOSPC ESPIPE EROFS
            EMLINK EPIPE EDOM ERANGE EDEADLK ENAMETOOLONG ENOLCK ENOSYS ENOTEMPTY ELOOP
            - ENOMSG EIDRM ECHRNG EL2NSYNC EL3HLT EL3RST ELNRNG EUNATCH ENOCSI
            EL2HLT EBADE EBADR EXFULL ENOANO EBADRQC EBADSLT - EBFONT ENOSTR
            ENODATA ETIME ENOSR ENONET ENOPKG EREMOTE ENOLINK EADV ESRMNT ECOMM
            EPROTO EMULTIHOP EDOTDOT EBADMSG EOVERFLOW ENOTUNIQ EBADFD EREMCHG ELIBACC ELIBBAD
            ELIBSCN ELIBMAX ELIBEXEC EILSEQ ERESTART ESTRPIPE EUSERS ENOTSOCK EDESTADDRREQ EMSGSIZE
            EPROTOTYPE ENOPROTOOPT EPROTONOSUPPORT ESOCKTNOSUPPORT EOPNOTSUPP EPFNOSUPPORT
            EAFNOSUPPORT EADDRINUSE EADDRNOTAVAIL ENETDOWN
            ENETUNREACH ENETRESET ECONNABORTED ECONNRESET ENOBUFS EISCONN ENOTCONN ESHUTDOWN ETOOMANYREFS ETIMEDOUT
            ECONNREFUSED EHOSTDOWN EHOSTUNREACH EALREADY EINPROGRESS ESTALE EUCLEAN ENOTNAM ENAVAIL EISNAM
            EREMOTEIO EDQUOT ENOMEDIUM EMEDIUMTYPE ECANCELED ENOKEY EKEYEXPIRED EKEYREVOKED EKEYREJECTED EOWNERDEAD
            ENOTRECOVERABLE ERFKILL EHWPOISON
        """),
        (512, """
            ERESTARTSYS ERESTARTNOINTR ERESTARTNOHAND ENOIOCTLCMD ERESTART_RESTARTBLOCK
            EPROBE_DEFER EOPENSTALE - - EBADHANDLE ENOTSYNC EBADCOOKIE ENOTSUPP
            ETOOSMALL ESERVERFAULT EBADTYPE EJUKEBOX EIOCBQUEUED ERECALLCONFLICT
        """),
    )
    for number, name in enumerate(names.split(), start)
    if name != '-'
}
# The tracer's regular syscall formatter prints these kernel restart codes
# through print_erestart(), never as a completed -1 error.
CLONE_FINAL_ERRNO_NAMES = {name for number, name in STRACE_ERRNOS.items() if number not in (512, 513, 514, 516)}
EXEC = {'execve', 'execveat'}
IO_URING = {'io_uring_setup', 'io_uring_enter', 'io_uring_register'}
SETUP_FLAGS = {name:1<<index for index,name in enumerate([
    'IOPOLL','SQPOLL','SQ_AFF','CQSIZE','CLAMP','ATTACH_WQ','R_DISABLED','SUBMIT_ALL',
    'COOP_TASKRUN','TASKRUN_FLAG','SQE128','CQE32','SINGLE_ISSUER','DEFER_TASKRUN',
    'NO_MMAP','REGISTERED_FD_ONLY','NO_SQARRAY','HYBRID_IOPOLL'])}
PREFIX = re.compile(r'^(\d+)(?:<([^>]*)>)?\s+(.*)$')
CALL = re.compile(r'^(\w+)\(')
RESUMED = re.compile(r'^<\.\.\. (\w+) resumed>')
ADDR = re.compile(r'sa_family=AF_INET6?\b[^{}]*')
QUOTED = r'"(?:[^"\\]|\\.)*"'
# A TCP socket as strace names it: its local address, then the peer it had by then, if any,
# e.g. <TCP:[127.0.0.1:45413]> or <TCP:[127.0.0.1:45413->127.0.0.1:39193]>.
TCP_ADDRESS = r'(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]):\d{1,5}'
TCP_NAME = re.compile(rf'^\w+\(\d+<(TCP(?:v6)?:\[{TCP_ADDRESS}(?:->({TCP_ADDRESS}))?)\]>')
# Any socket that strace could look up, e.g. <TCP:[224108850]>, <UDPv6:[...]> or <UNIX-STREAM:[...]>.
SOCKET_LABEL = re.compile(r'^\w+\(\d+<(?!socket:)[\w-]+:\[')
UNNAMED = ''
# A record of a call that can set a peer: the end of a split one, or a whole one or its beginning.
PEER_RECORD = re.compile(r'(?:(\d+)(?:<[^>]*>)?\s+)?'
                         r'(?:<\.\.\. (connect|sendto|sendmsg|sendmmsg) resumed>|(connect|sendto|sendmsg|sendmmsg)\()(.*)')
# Any other error means that this call connected nothing. After these two the connection can still be made.
CONNECT_REFUSED = re.compile(r'\)\s+=\s+-1 (?!EINPROGRESS\b|EINTR\b)')
REGISTER_ENTRY = '???( <unfinished ...>'
REGISTER_RESUME_HEAD = '<... ??? resumed>)'
REGISTER_LINE_HEAD = '???()'
# strace 7.3 (https://github.com/strace/strace/blob/v7.3/) print_event_exit()
# prints this resume as ')', one space, tabto() and '= ?' (src/strace.c
# #L3683-L3719). When nothing was printed since the task's '???(' entry, it
# leaves out '<... ??? resumed>' and continues the entry's own line, which then
# reads '???()'. tabto() pads with spaces up to the default alignment column,
# counted from the start of the '<pid><comm> ' leader (src/strace.c#L969-L974,
# DEFAULT_ACOLUMN in src/defs.h#L73-L74). The audit passes no -a/--columns, so
# the column is exactly 40.
STRACE_ALIGNMENT_COLUMN = 40
# strace 7.3 reads comm from /proc/<pid>/comm with fgets() into PROC_COMM_LEN
# (16) bytes and strips trailing newlines (src/strace.c#L1020-L1046,
# src/defs.h#L332), so it has 1..15 bytes and no NUL or newline.
STRACE_COMM_BYTES = 15
STRACE_COMM_TOKEN = re.compile(r'\\(?:[0-7]{1,3}|["\\fnrtv])|[^\\]|\\')
STRACE_CONTROL_ESCAPES = {'\f': 'f', '\n': 'n', '\r': 'r', '\t': 't', '\v': 'v'}
CLOSE_ARGUMENT = r'close\(\s*(-?[0-9]{1,10})(?:<(?:[^<>]|->)*>)?\s*'
CLOSE_MISSING_RETURN = re.compile(CLOSE_ARGUMENT + r'\)\s+=\s+\?')
CLOSE_PENDING = re.compile(CLOSE_ARGUMENT)


def quote_strace_comm(raw):
    """Quote comm bytes as strace 7.3 print_comm_str() prints them.

    print_comm_str() (src/strace.c#L857-L865) calls string_quote() without
    quotes, -x or extra flags and with '<>' escaped (src/util.c#L1191-L1248):
    quote and backslash get a backslash, \\f\\n\\r\\t\\v use letters, other
    bytes outside 0x20..0x7e plus '<' and '>' use the shortest octal form, or
    three digits before an octal digit (sprint_byte_oct(), src/print_utils.h
    #L41-L60).
    """
    quoted = []
    for index, byte in enumerate(raw):
        char = chr(byte)
        if char in '"\\':
            quoted.append('\\' + char)
        elif char in STRACE_CONTROL_ESCAPES:
            quoted.append('\\' + STRACE_CONTROL_ESCAPES[char])
        elif 0x20 <= byte < 0x7f and char not in '<>':
            quoted.append(char)
        else:
            octal_next = index + 1 < len(raw) and 0x30 <= raw[index + 1] <= 0x37
            quoted.append('\\' + format(byte, '03o' if octal_next else 'o'))
    return ''.join(quoted)


def is_strace_comm(text):
    """Accept only a comm that strace 7.3 can print, byte for byte."""
    letters = {letter: char for char, letter in STRACE_CONTROL_ESCAPES.items()}
    raw = bytearray()
    # The tokens cover the whole text; re-quoting rejects every other form.
    for token in STRACE_COMM_TOKEN.findall(text):
        if len(token) == 1:
            value = ord(token)
        elif token[1] in '01234567':
            value = int(token[1:], 8)
        else:
            value = ord(letters.get(token[1], token[1]))
        if not 0 < value <= 0xff or value == 0x0a:
            return False
        raw.append(value)
    return 1 <= len(raw) <= STRACE_COMM_BYTES and quote_strace_comm(raw) == text


def is_register_exit(line, prefix, head):
    """Match strace 7.3's exit from an unreadable-register entry with its exact padding.

    ``head`` is what precedes the padding: the resume text, or the entry itself
    when strace kept both on one line. ``prefix`` is the PREFIX match of the
    whole record. Its leader must be the
    one printleader() writes for -f -o (src/strace.c#L899-L917): the decimal
    PID without leading zeros, then '<comm> ' with the comm quoted as above,
    or '%-5u ' when strace has no comm. Any other gap or leader is not this
    record.
    """
    if prefix is None:
        return False
    pid, comm = prefix[1], prefix[2]
    if not re.fullmatch(r'[1-9][0-9]*', pid):
        return False
    if comm is None:
        leader = f'{pid:<5} '
    elif is_strace_comm(comm):
        leader = f'{pid}<{comm}> '
    else:
        return False
    if prefix.string != leader + line:
        return False
    column = len(leader) + len(head) + 1
    padding = 1 + max(0, STRACE_ALIGNMENT_COLUMN - column)
    return line == head + ' ' * padding + '= ?'


def is_register_resume(line, prefix):
    return is_register_exit(line, prefix, REGISTER_RESUME_HEAD)


def is_register_line(line, prefix):
    return is_register_exit(line, prefix, REGISTER_LINE_HEAD)


def is_register_terminal(line, with_kernel):
    return line.startswith('+++ killed by ') or with_kernel and line.startswith('+++ exited with ')


def decode_path(quoted):
    """Decode only complete strace C strings (including UTF-8 octal filenames)."""
    value = quoted[1:-1]
    raw = bytearray()
    i = 0
    escapes = {'a': 7, 'b': 8, 'f': 12, 'n': 10, 'r': 13, 't': 9, 'v': 11, '\\': 92, '"': 34}
    while i < len(value):
        char = value[i]
        if char != '\\':
            raw.extend(char.encode('utf-8')); i += 1; continue
        i += 1
        if i == len(value):
            raise ValueError('Truncated path escape')
        match = re.match(r'[0-7]{1,3}', value[i:])
        if match:
            raw.append(int(match[0], 8)); i += len(match[0]); continue
        if value[i] == 'x' and re.match(r'[0-9a-fA-F]{2}', value[i+1:i+3]):
            raw.append(int(value[i+1:i+3], 16)); i += 3; continue
        if value[i] not in escapes:
            raise ValueError('Unknown path escape')
        raw.append(escapes[value[i]]); i += 1
    return raw.decode('utf-8', 'surrogateescape')


# A record that could not be interpreted is deleted with its trace, so its syntax
# is the only evidence left. Everything outside this vocabulary is a placeholder.
RECORD_TOKENS = re.compile(
    r'(?P<keep><unfinished \.\.\.>|<\.\.\. (?:[a-z0-9_]{1,32}|\?\?\?) resumed>|<unavailable>|[-\d.]+|[()\[\]{}=?,|&+*:;!~/ ])'
    r'|(?P<quoted>"(?:[^"\\]|\\.)*"?)|(?P<label><(?:->|"(?:[^"\\]|\\.)*"|[^<>"])*>?)|(?P<word>[^\W\d]\w*)|.', re.S)
RECORD_WORDS = NETWORK | UDP_META | FD_META | FORK | EXEC | IO_URING | FATAL_SIGNALS | set(STRACE_ERRNOS.values()) | {
    'NULL', 'sa_family', 'AF_INET', 'AF_INET6', 'AF_UNIX', 'AF_NETLINK', 'AF_UNSPEC', 'sin_port', 'sin6_port', 'htons',
    'sin_addr', 'inet_addr', 'inet_pton', 'msg_name', 'msg_namelen', 'deleted', 'exited', 'killed', 'with', 'by'}
RECORD_PEER = re.compile(r'<(?:TCP|UDP)(?:v6)?:\[[0-9a-fA-F.:\[\]>-]*\]>')
RECORD_KERNEL_FILE = re.compile(r'<anon_inode:(?:inotify|\[(?:eventpoll|eventfd|io_uring|pidfd|signalfd|timerfd)\])>')
RECORD_LIMIT = 200
GAP_LIMIT = 50


def redact_record(line):
    """Keep strace syntax and socket peers, never a path, an argument or a payload."""
    def token(match):
        value = match[0]
        if match['keep'] or match['word'] and value in RECORD_WORDS:
            return value
        if match['quoted']:
            try:
                return f'"{ipaddress.ip_address(value.strip(chr(34)))}"'
            except ValueError:
                return '"..."'
        if match['label']:
            if RECORD_PEER.fullmatch(value) or RECORD_KERNEL_FILE.fullmatch(value):
                return value
            kind = re.match(r'<(UNIX|NETLINK|pipe|socket|anon_inode)\b', value)
            return f'<{kind[1]}>' if kind else '<file>' if value.startswith('</') else '<other>'
        return 'x'
    text = RECORD_TOKENS.sub(token, line)
    return text if len(text) <= RECORD_LIMIT else text[:RECORD_LIMIT] + '...'


def read_address(value):
    """The address and port of one printed IP socket address, or None where strace printed no such field."""
    address = re.search(r'(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"', value)
    port = re.search(r'sin6?_port=htons\((\d+)\)', value)
    return address and address[1], port and port[1]


def peer_calls(paths):
    """Yield every connect and addressed send, with the two parts of a split record joined.

    sendmmsg prints its addresses only when it returns. A call that never returned
    comes without a result, and a result without its entry comes without a descriptor.
    """
    for path in paths:
        entered = {}
        # Read line by line: a trace can take most of the auditor's memory.
        with path.open() as trace:
            for raw in trace:
                record = PEER_RECORD.match(raw)
                if not record: continue
                task, resumed, call, rest = record.groups()
                if resumed:
                    line = entered.pop(task, resumed + '(') + rest
                else:
                    line = call + '(' + rest
                    if '<unfinished ...>' in rest:
                        line, entered[task] = entered.get(task), line.replace('<unfinished ...>', '')
                if line: yield line
        yield from entered.values()


def tcp_peers(paths):
    """Settle the peer of each TCP name from the whole capture.

    strace -yy looks a socket up once and keeps that name for the socket's whole
    life, so a name can lack a peer or keep an old one. Only connect and a send with
    MSG_FASTOPEN set a peer, and both print the name with the address.

    Returns the peer for a name without one, when all those calls agree on it and
    at least one of them can have connected. Returns None for a name whose own peer
    any of them contradicts. An address that is not a readable IP address, such as
    AF_UNSPEC, which disconnects, agrees with nothing. A call whose descriptor strace
    could not name may be on any socket, so then no peer is filled in.
    """
    named, connected = {}, set()
    for line in peer_calls(paths):
        if not line.startswith('connect(') and 'MSG_FASTOPEN' not in line: continue
        tcp = TCP_NAME.match(line)
        if tcp:
            name = tcp[1]
            peers = named.setdefault(name, (tcp[2], set()))[1]
            for value in ADDR.findall(line) or ['']:
                address, port = read_address(value)
                peers.add(None if not address or not port else
                          (f'[{address}]' if ':' in address else address) + ':' + port)
        elif SOCKET_LABEL.match(line):
            # A UNIX or UDP socket, or a TCP socket without an address yet, has no name to settle.
            continue
        else:
            name = UNNAMED
        if not CONNECT_REFUSED.search(line): connected.add(name)
    settled = {}
    for name, (own, peers) in named.items():
        if own is not None:
            if peers != {own}: settled[name] = None
        elif len(peers) == 1 and None not in peers and name in connected and UNNAMED not in connected:
            settled[name] = next(iter(peers))
    return settled


def canonical(value):
    return str(Path(value).resolve())


def clone_arguments(call):
    """Compare the printed clone arguments across attempts."""
    # Joining an unfinished entry can leave a space before the next comma.
    return re.sub(r'\s+,', ',', call[1].strip())


def matches_clone_retry(expected, call):
    arguments = clone_arguments(call)
    if arguments == expected:
        return True
    if not CLONE_PID_RESULT.fullmatch(call[2]):
        return False
    # strace can replace the parent_tid pointer with its written value on success.
    original, pointers = CLONE_TID_POINTER.subn(', parent_tid=', expected)
    retried, outputs = CLONE_TID_OUTPUT.subn(', parent_tid=', arguments)
    return pointers == outputs == 1 and original == retried


def is_clone_error_result(result):
    """Recognize a final error in the pinned strace syscall formatter."""
    named = CLONE_NAMED_ERROR.fullmatch(result)
    if named:
        return named[1] in CLONE_FINAL_ERRNO_NAMES
    numeric = CLONE_NUMERIC_ERROR.fullmatch(result)
    if not numeric:
        return False
    # print_err_ret uses the decimal fallback only for unnamed kernel errors.
    code = int(numeric[1])
    return code <= 4095 and code not in STRACE_ERRNOS


def is_fatal_signal_exit(line):
    """Match a WTERMSIG record for a fatal signal on the supported Linux ABIs."""
    terminal = SIGNALED_EXIT.fullmatch(line)
    if not terminal:
        return False
    permitted = CORE_DUMP_SIGNALS if terminal[2] else FATAL_SIGNALS
    return terminal[1] in permitted


def analyze_processes(paths, scope_executables=(), require_executables=(), require_lifecycle=False, kernel_capture=None,
                      *, task_evidence=None):
    """Scope by successful exec roots plus all forks/threads, never by address/name."""
    selected = {canonical(path) for path in scope_executables}
    required = {canonical(path) for path in require_executables}
    states, parents, roots, matches = {}, {}, set(), set()
    root_executables = {}
    fork_at, executions = {}, {}
    clone_threads, clone_restarts, io_calls = {}, {}, []
    pending_clone_restarts = {}
    signaled_clone_restarts = set()
    sequence = 0
    classification_issues = []
    observed_order = []
    udp_records = []
    pending = {}
    terminal_stops = {}
    terminal_at, terminal_shapes = {}, {}
    register_holes, register_lines, hole_resumes = {}, {}, set()
    result_holes = {}
    peers = tcp_peers(sorted(paths))
    completed_peers = set()
    # The strace text behind each open gap, for the redacted failure report only.
    current = {'sequence': 0, 'text': None}
    gap_records = {}
    invalid_terminal_stops = set()
    def count_result_gap(pid, call, line, started):
        kind = 'other-result-gap'
        if call == 'close':
            match = CLOSE_MISSING_RETURN.fullmatch(line)
            pending_match = CLOSE_PENDING.fullmatch(line) if pid in pending and pending[pid][2] == started else None
            descriptor = match or pending_match
            if descriptor is not None and -0x80000000 <= int(descriptor[1]) <= 0x7fffffff:
                kind = 'close-pending-complete-argument' if pending_match else 'close-return-unavailable'
        task_evidence.gap(pid, kind)

    def state(pid, name=None):
        if pid not in states:
            states[pid] = {'pid': pid, 'process': 'unknown', 'events': [], 'unparsed': 0, 'finished': False,
                           'io_uring': [], 'external_accepts':0,'unparsed_kinds':{}}
            observed_order.append(pid)
        if name and re.fullmatch(r'[A-Za-z0-9_.+ -]{1,64}', name):
            states[pid]['process'] = name
        return states[pid]

    def note_gap(pid):
        if pid is not None and current['text'] is not None:
            gap_records.setdefault((pid, current['sequence']), current['text'])

    def unparsed(pid, kind, count=1, call=None):
        item=state(pid)
        if count>0:note_gap(pid)
        key=kind+(':'+call if call in NETWORK | FD_META | UDP_META else '')
        item['unparsed']+=count
        item['unparsed_kinds'][key]=item['unparsed_kinds'].get(key,0)+count
        if item['unparsed_kinds'][key]==0:del item['unparsed_kinds'][key]

    def classification_issue(reason, pid=None, call=None):
        # Only fixed reason codes and numeric task identities enter reports.
        # Never include trace text, executable paths, argv or environment.
        issue = {'reason': reason}
        if pid is not None: issue['pid'] = pid
        if call in FORK | EXEC: issue['syscall'] = call
        classification_issues.append(issue)
        note_gap(pid)

    def unknown(pid, call, kind='incomplete'):
        if call in NETWORK:
            unparsed(pid,kind,call=call)
        elif call in IO_URING:
            state(pid)['io_uring'].append(call)
            io_calls.append({'pid':pid,'call':call,'result':None,'fd':None,'flags':None,'sequence':0})
        elif call in FD_META | UDP_META:
            unparsed(pid,kind,call=call)
        else:
            classification_issue('incomplete_syscall', pid, call)

    def record(pid, line, started):
        item = state(pid)
        # Joining an unfinished entry can introduce whitespace immediately
        # after '('; it is lexical whitespace, not an unknown destination.
        line = re.sub(r'^(\w+\()\s+', r'\1', line)
        current.update(sequence=started, text=line)
        udp_records.append((pid, line, started, sequence))
        clone = CLONE_CALL.fullmatch(line) if line.startswith('clone(') else None
        awaiting_clone = pid in pending_clone_restarts
        if awaiting_clone and not SIGNAL_NOTICE.fullmatch(line):
            expected = pending_clone_restarts.pop(pid)
            # Only the next call on this task can complete the interrupted
            # clone. A fatal signal can preempt it before a retry even starts.
            if pid not in pending and is_fatal_signal_exit(line):
                signaled_clone_restarts.add(pid)
            elif pid in pending or clone is None or not matches_clone_retry(expected, clone):
                classification_issue('unknown_fork_result', pid, 'clone')
        if line.startswith('+++'):
            if re.match(r'^\+\+\+ (?:exited with |killed by |superseded by execve in pid )', line):
                item['finished'] = True
                if line.startswith(('+++ killed by ','+++ exited with ')):terminal_at[pid]=started
            else:
                classification_issue('unknown_terminal_record', pid)
            return
        match = CALL.match(line)
        if not match:
            if line and not line.startswith(('+++', '---')):
                classification_issue('unknown_record', pid)
                if task_evidence is not None:
                    task_evidence.note(task_evidence.gap, pid, 'unclassified-record')
                # Privacy-safe shape diagnostics: raw traces are intentionally
                # deleted. Never export arbitrary tokens, paths or payloads.
                classification_issues[-1].update(
                    recordShape=('register_unavailable' if line.startswith('???') else
                                 'resumed' if line.startswith('<...') else 'other'),
                    recordLength=len(line), sequence=started)
            return
        call = match[1]
        if call in NETWORK | FD_META | UDP_META and not re.search(r'\)\s+=\s+(?:-?\d+|0x[0-9a-f]+)(?:<.*>)?(?:\(deleted\))?(?:\s.*)?$', line):
            unparsed(pid,'result',call=call)
            if call in NETWORK or call=='close':
                result_holes[(pid,started)]=call
                if task_evidence is not None:
                    task_evidence.note(count_result_gap, pid, call, line, started)
        if call in UDP_META:
            if call=='unshare' and 'CLONE_FILES' in line:
                result=re.search(r'\)\s+=\s+(-?\d+)(?:\s.*)?$',line)
                io_calls.append({'pid':pid,'call':'unshare','sequence':started,
                                 'result':int(result[1]) if result else None})
            return
        if call in FD_META:
            # Track numeric FD transitions even when -yy could not annotate a
            # ring alias. File paths and mmap addresses never enter reports.
            ring_label=bool(re.search(r'anon_inode[^>]*io_uring',line))
            unknown_close=call=='close' and (pid,started) in result_holes
            args=re.match(r'^\w+\((-?\d+)(?:<[^>]*>)?(?:,\s*(\d+))?',line)
            ring_fd=re.search(r'(-?\d+)<anon_inode[^>]*io_uring[^>]*>',line)
            mapped_fd=re.match(r'^\w+\([^,]*,[^,]*,[^,]*,[^,]*,\s*(-?\d+)',line) if call in ('mmap','mmap2') else None
            result=re.search(r'\)\s+=\s+(-?\d+|0x[0-9a-f]+)',line)
            entry={'pid':pid,'call':call,'sequence':started,'result':int(result[1],0) if result else None,
                   'fd':((int(mapped_fd[1]) if mapped_fd else int(ring_fd[1]) if ring_fd else None)
                         if call in ('mmap','mmap2') else int(args[1]) if args else None),
                   'genericMetadata':not ring_label and call not in ('close_range','dup2','dup3')}
            if unknown_close:
                entry['result']=None
                entry['genericClose']=not ring_label
            entry.update(cloexec='CLOEXEC' in line,duplicate=call.startswith('dup') or 'F_DUPFD' in line,
                         setfd='F_SETFD' in line,lastFd=(int(args[2]) if args and args[2] else
                         0xffffffff if call=='close_range' and '~0U' in line else None))
            entry['unshare']='CLOSE_RANGE_UNSHARE' in line
            io_calls.append(entry);return
        if call in IO_URING:
            # Submission queues may perform networking without connect/send*
            # syscalls. Even denied setup or an inherited-ring enter/register
            # makes this task's network evidence unsupported, never zero.
            item['io_uring'].append(call)
            result=re.search(r'\)\s+=\s+(-?\d+)(?:<[^>]*>)?(?:\s.*)?$',line)
            entry={'pid':pid,'call':call,'sequence':started,'result':int(result[1]) if result else None}
            error=re.search(r'=\s+-1\s+(\w+)',line)
            entry['error']=error[1] if error else None
            entry['registeredRing']='REGISTERED_RING' in line or 'REGISTER_RING_FDS' in line
            if call=='io_uring_setup':
                flag_match=re.search(r'\bflags=([^,}]+)',line)
                value=0
                try:
                    for token in (re.sub(r'/\*.*?\*/','',flag_match[1]).strip().split('|') if flag_match else ['UNKNOWN']):
                        value |= SETUP_FLAGS[token.removeprefix('IORING_SETUP_')] if token.startswith('IORING_SETUP_') else int(token,0)
                    entry['flags']=value
                except (KeyError,ValueError):entry['flags']=None
            else:
                fd=re.match(r'^\w+\((-?\d+)(?:<[^>]*>)?,',line)
                entry['fd']=int(fd[1]) if fd else None
            io_calls.append(entry)
            return
        if call in FORK:
            if call == 'clone':
                # CLONE_CALL splits at the first return delimiter. Validate
                # the entire result so a second delimiter can't hide a gap.
                returned = clone[2] if clone else ''
                if returned == CLONE_RESTART_NOTICE:
                    clone_restarts[pid] = clone_restarts.get(pid, 0) + 1
                    if item['finished'] or pid in pending:
                        classification_issue('unknown_fork_result', pid, call)
                    else:
                        pending_clone_restarts[pid] = clone_arguments(clone)
                    return
                if is_clone_error_result(returned) or (returned == '0' and not awaiting_clone):
                    return
                result = CLONE_PID_RESULT.fullmatch(returned)
                if not result:
                    classification_issue('unknown_fork_result', pid, call); return
                child = int(result[2] or result[1])
            else:
                result = re.search(r'\)\s+=\s+(-?\d+)(?:<[^>]*>)?(.*)$', line)
                if not result:
                    classification_issue('unknown_fork_result', pid, call); return
                child = int(result[1])
                translated = re.search(r"/\* (\d+) in strace's PID NS \*/", result[2])
                if child > 0 and translated:
                    child = int(translated[1])
            if child > 0:
                if child == pid or child in parents:
                    classification_issue('conflicting_fork_edge', child, call)
                else:
                    parents[child] = pid
                    fork_at[child] = started
                    clone_threads[child] = 'CLONE_THREAD' in line
                    io_calls.append({'call':'fork','pid':pid,'child':child,'shareFiles':'CLONE_FILES' in line,
                                     'sequence':started,'result':child})
            return
        if call in EXEC:
            if not re.search(r'=\s+0(?:\s|$)', line):
                if '= -1 ' not in line: classification_issue('unknown_exec_result', pid, call)
                return
            pattern = rf'^execve\(({QUOTED}),' if call == 'execve' else rf'^execveat\([^,]+, ({QUOTED}),'
            filename = re.match(pattern, line)
            if not filename:
                classification_issue('unknown_exec_filename', pid, call); return
            try:
                executable = decode_path(filename[1])
                # Trace filenames always follow Linux/POSIX rules, including offline tests on Windows.
                if not PurePosixPath(executable).is_absolute():
                    if selected: classification_issue('relative_exec_filename', pid, call)
                    return
            except (OSError, ValueError, RuntimeError):
                classification_issue('invalid_exec_filename', pid, call); return
            executions.setdefault(pid, []).append((started, executable))
            io_calls.append({'call':'exec','pid':pid,'sequence':started,'result':0})
            return
        if call not in NETWORK:
            classification_issue('unknown_syscall', pid); return
        accepted=call in ('accept','accept4')
        if accepted and re.search(r'=\s+-1\b',line):return
        # Give a send the peer that the whole capture settled for this name. A name
        # whose peer was contradicted loses it and is as unknown as one without any.
        tcp=TCP_NAME.match(line)
        if tcp and call!='connect' and not accepted and tcp[1] in peers:
            name=tcp[1]
            if peers[name] is None:line=line.replace(name,name.removesuffix('->'+tcp[2]),1)
            else:
                line=line.replace(name,name+'->'+peers[name],1)
                completed_peers.add((pid,started))
        def destination(address, port):
            try:
                parsed = ipaddress.ip_address(address.strip('[]'))
                port = int(port)
                if not 0 <= port <= 65535: raise ValueError('Invalid port')
            except ValueError:
                unparsed(pid,'invalid_destination',call=call); return
            effective = parsed.ipv4_mapped if isinstance(parsed, ipaddress.IPv6Address) else None
            local = (effective or parsed).is_loopback and port != 53
            if accepted and not local:item['external_accepts']+=1
            item['events'].append({'pid': pid, 'process': item['process'], 'syscall': call,
                                   'address': str(parsed), 'port': port, 'external': not local and not accepted,
                                   'direction':'inbound' if accepted else 'outbound',
                                   '_sequence': started, 'failed': bool(re.search(r'= -1\b', line))})

        destinations = ADDR.findall(line)
        if not destinations and 'sa_family=AF_' in line and not any(
                family in line for family in ('AF_UNIX', 'AF_NETLINK', 'AF_UNSPEC')):
            unparsed(pid,'unknown_address_family',call=call)
        for value in destinations:
            address, port = read_address(value)
            if not address or not port:
                unparsed(pid,'address_fields',call=call); continue
            destination(address, port)
        if accepted and not destinations and not any(family in line for family in ('AF_UNIX','UNIX')):
            peer=re.search(r'=\s+\d+<(?:TCP|UDP)(?:v6)?:\[(.*?)\]>',line)
            if peer and '->' in peer[1]:
                address,separator,port=peer[1].rsplit('->',1)[1].rpartition(':')
                if separator:destination(address,port)
                else:unparsed(pid,'accept_peer',call=call)
            else:unparsed(pid,'accept_peer',call=call)
        # A selected child can inherit an already-connected socket from an
        # unselected parent. Decode the peer at send time; its connect need not
        # have happened inside the selected tree. -yy provides kernel FD peers.
        null_count = (1 if call in ('send', 'write', 'writev') and re.match(r'\w+\(\d+<(?:TCP|UDP)(?:v6)?:\[[^>]*->', line) else
                      1 if call == 'sendto' and re.search(r', NULL, 0\s*(?:\)\s+=|$)', line) else
                      len(re.findall(r'msg_name=NULL', line)) if call in ('sendmsg', 'sendmmsg') else 0)
        # Only UDP is known to send to the address in the call. A connected TCP socket
        # ignores it, so judge the socket's own peer as well.
        if destinations and call in ('sendto','sendmsg','sendmmsg') and not re.match(r'\w+\(\d+<UDP(?:v6)?:',line):
            null_count=max(null_count,1)
        if not destinations and not any(family in line for family in ('AF_UNIX', 'AF_NETLINK', 'AF_UNSPEC')):
            if call == 'connect' or call in ('send', 'sendto', 'sendmsg', 'sendmmsg') and not null_count:
                unparsed(pid,'destination',call=call)
        if call in ('write', 'writev') and re.match(r'\w+\(\d+<socket:', line):
            unparsed(pid,'socket_peer',call=call)
        if call == 'sendmmsg' and 'msg_name=' not in line:
            unparsed(pid,'message_vector',call=call)
        if null_count:
            fd = re.match(r'^\w+\(\d+<(.+?)>,', line)
            peer = fd[1] if fd else ''
            if peer.startswith(('UNIX', 'NETLINK')) or re.fullmatch(r'UDP(?:v6)?:\[[^>]*\]', peer) and '->' not in peer:
                return
            connection = re.fullmatch(r'(?:TCP|UDP)(?:v6)?:\[(.*)\]', peer)
            if not connection or '->' not in connection[1]:
                unparsed(pid,'send_peer',null_count,call)
            else:
                address, separator, port = connection[1].rsplit('->', 1)[1].rpartition(':')
                if not separator:
                    unparsed(pid,'send_peer',null_count,call)
                else:
                    for _ in range(null_count): destination(address, port)

    for index, path in enumerate(sorted(paths)):
        legacy_pid = int(path.suffix[1:]) if path.suffix[1:].isdigit() else -(index+1)
        for raw in path.read_text().splitlines():
            sequence += 1
            if not raw: continue
            prefix = PREFIX.match(raw)
            if prefix:
                pid, name, line = int(prefix[1]), prefix[2], prefix[3]
            else:
                pid, name, line = legacy_pid, None, raw
            current.update(sequence=sequence, text=line)
            if not prefix and selected and line: classification_issue('missing_task_prefix', pid)
            state(pid, name)
            # Keep register stubs blocking until independent kernel proof.
            # With kernel evidence, signal notifications and normal termination
            # can delimit the same final hole. Known calls, ambiguous edges,
            # pending fork/exec and post-termination records remain fatal.
            unreadable_resume = is_register_resume(line, prefix)
            unreadable_line = is_register_line(line, prefix)
            unreadable_entry = line == REGISTER_ENTRY or unreadable_line
            signal_record=line.startswith('--- SIG')
            final_record=is_register_terminal(line, kernel_capture is not None)
            if pid in signaled_clone_restarts:
                signaled_clone_restarts.remove(pid)
                classification_issue('unknown_fork_result', pid, 'clone')
            if (unreadable_entry or unreadable_resume) and pid in pending_clone_restarts:
                del pending_clone_restarts[pid]
                classification_issue('unknown_fork_result', pid, 'clone')
            if pid in terminal_stops:
                shape=('signal' if signal_record else 'resume' if unreadable_resume else
                       'exit' if final_record else 'register-entry' if unreadable_entry else 'other')
                if len(terminal_shapes[pid])<8:terminal_shapes[pid].append(shape)
                if pid in terminal_at or not (final_record or unreadable_resume or kernel_capture is not None and signal_record):
                    invalid_terminal_stops.add(pid)
            if unreadable_entry:
                if task_evidence is not None:
                    task_evidence.note(task_evidence.gap, pid, 'register-entry')
                if pid in pending or pid in terminal_stops:
                    invalid_terminal_stops.add(pid)
                terminal_stops[pid] = sequence
                register_holes[pid] = register_holes.get(pid, 0) + 1
                register_lines[pid] = line
                terminal_shapes.setdefault(pid,['register-entry'])
                # This line already holds the entry's exit, so a resume after it belongs to no entry.
                if unreadable_line: hole_resumes.add(pid)
                continue
            if unreadable_resume:
                if task_evidence is not None:
                    task_evidence.note(task_evidence.gap, pid, 'register-resume')
                if pid not in terminal_stops or pid in hole_resumes:
                    classification_issue('unknown_resumed_syscall', pid)
                else:
                    hole_resumes.add(pid)
                    register_holes[pid] += 1
                continue
            call = CALL.match(line)
            resumed = RESUMED.match(line)
            if '<unfinished ...>' in line:
                if pid in pending:
                    current.update(sequence=pending[pid][2], text=pending[pid][1] + '<unfinished ...>')
                    unknown(pid, pending[pid][0],'overwritten_entry')
                    current.update(sequence=sequence, text=line)
                if not call:
                    classification_issue('unknown_unfinished_syscall', pid); continue
                pending[pid] = (call[1], line.replace('<unfinished ...>', ''), sequence)
                continue
            started = sequence
            if resumed:
                previous = pending.pop(pid, None)
                if not previous or resumed[1] != previous[0]:
                    unknown(pid, resumed[1],'unmatched_resume'); continue
                line = previous[1] + line.split(' resumed>', 1)[1]
                started = previous[2]
            record(pid, line, started)
    for pid, (call, _line, _started) in pending.items():
        current.update(sequence=_started, text=_line + '<unfinished ...>')
        if kernel_capture is not None and call in NETWORK | {'close'}:
            record(pid,_line,_started)
        else: unknown(pid, call,'pending_at_end')
    current['text'] = None
    for pid in pending_clone_restarts:
        classification_issue('unknown_fork_result', pid, 'clone')
    for pid, at in terminal_stops.items():
        current.update(sequence=at, text=register_lines[pid])
        if pid in invalid_terminal_stops or terminal_at.get(pid, 0) <= at:
            classification_issue('unknown_unfinished_syscall', pid)
            classification_issues[-1]['registerRecordKinds']=terminal_shapes[pid]
        else:
            # An attributable decode failure remains unparsed in this PID's
            # tree. It blocks selected trees and whole-command enforcement;
            # an unselected sibling is retained in the report-only measurement.
            unparsed(pid,'register_stub',register_holes[pid])
    current['text'] = None

    # Resolve /proc/self/exe from the captured executable inherited at fork,
    # never from the auditor's /proc or from a mutable process/thread name.
    # Fork entry positions also handle children that exec before parent resume.
    cache = {}
    resolving = set()
    def image_before(pid, before):
        key = (pid, before)
        if key in cache: return cache[key]
        if key in resolving: return None
        resolving.add(key)
        previous = [(at, path) for at, path in executions.get(pid, []) if at < before]
        if previous:
            at, path = max(previous)
            if path in ('/proc/self/exe', '/proc/thread-self/exe'):
                result = image_before(pid, at)
            elif re.fullmatch(r'/proc/\d+/exe', path):
                # A number inside a pathname is namespace-local and has no
                # typed strace translation. Do not mistake it for a tracer PID.
                result = None
            elif path.startswith('/proc/'):
                result = None
            else:
                result = canonical(path)
        elif pid in parents:
            result = image_before(parents[pid], fork_at[pid])
        else:
            result = None
        resolving.remove(key); cache[key] = result
        return result

    for pid, entries in executions.items():
        for at, _path in entries:
            executable = image_before(pid, at + 1)
            if executable is None:
                if selected: classification_issue('unresolved_exec_image', pid)
            elif executable in selected:
                roots.add(pid); matches.add(executable)
                root_executables[pid] = Path(executable).name

    if require_lifecycle:
        for pid, item in states.items():
            if not item['finished']: classification_issue('missing_terminal_record', pid)
    if (selected or require_lifecycle) and states:
        # The traced command is the only permitted parentless task. Every other
        # PID/TID must have a captured fork edge, including reparented descendants.
        for pid in states:
            if pid != observed_order[0] and pid not in parents: classification_issue('missing_fork_edge', pid)
        if selected and not roots: classification_issue('missing_selected_root')
        for child in parents:
            if child not in states: classification_issue('missing_child_records', child)
        for _ in required - matches: classification_issue('missing_required_executable')
        for child in parents:
            seen = set()
            current = child
            while current in parents:
                if current in seen:
                    classification_issue('cyclic_fork_edges', child); break
                seen.add(current); current = parents[current]
    included = set(roots)
    while selected:
        more = {child for child, parent in parents.items() if parent in included} - included
        if not more: break
        included.update(more)

    def tgid(pid):
        seen=set()
        while clone_threads.get(pid):
            if pid in seen:return None
            seen.add(pid);pid=parents.get(pid)
        return pid

    ring_evidence=None
    if kernel_capture is not None:
        from uring.policy import reconcile
        for call in io_calls:
            call['tgid']=tgid(call['pid'])
            if call['call']=='fork':call['childTgid']=tgid(call['child'])
        ring_evidence=reconcile(kernel_capture,io_calls,set(states),included if selected else set(states),
                                task_evidence=task_evidence)
        classification_issues.extend(ring_evidence['globalIssues'])

    from udpLifecycle import analyze as analyze_udp
    intervals=[(pid,start,terminal_at[pid]) for pid,start in terminal_stops.items()
               if pid not in invalid_terminal_stops and terminal_at.get(pid,0)>start] if kernel_capture is not None else []
    udp_metadata={}
    exempt, udp_writes, udp_issues = analyze_udp(udp_records, ring_evidence, tgid, intervals, udp_metadata)
    for issue in udp_issues:
        state(issue['pid'])
    event_keys = {(pid, event['_sequence']): event for pid, item in states.items() for event in item['events']}
    network_evidence = None
    object_evidence = None
    legacy_exempt = exempt
    exempt = set()
    if kernel_capture is not None:
        from uring.network import reconcile as reconcile_network
        eligible = {pid: count for pid, count in register_holes.items()
                    if pid not in invalid_terminal_stops and terminal_at.get(pid, 0) > terminal_stops[pid]}
        blocked_udp={issue['pid'] for issue in udp_issues if issue['reason'] in
                     ('udp_lifetime_unparsed_register','udp_duplicate_untracked_fd')}
        eligible={pid:count for pid,count in eligible.items() if pid not in blocked_udp}
        if classification_issues: eligible = {}
        blocked_metadata={issue['pid'] for issue in udp_issues} | {
            pid for pid,issues in ring_evidence['issuesByPid'].items() if issues}
        metadata_allowed={key for key,call in result_holes.items() if call=='close' and key[0] not in blocked_metadata}
        if classification_issues:metadata_allowed=set()
        network_evidence = reconcile_network(kernel_capture, udp_records, eligible, set(states), ring_evidence,
                                             {pid: tgid(pid) for pid in states},parents,
                                             {pid for pid,item in states.items() if item['finished']} if not classification_issues else set(),
                                             set(event_keys) | {(pid,seq) for pid,seq,call,connects in udp_writes if connects},
                                             metadata_allowed=metadata_allowed, task_evidence=task_evidence,
                                             completed_peers=completed_peers)
        from uring.socketObjects import reconcile as reconcile_objects
        connect_keys={key for key,event in event_keys.items() if event['syscall']=='connect'}
        proven_tcp={(operation['pid'],operation['sequence']) for operation in network_evidence['operationDiagnostics']
                    if operation['reconciled'] and set(operation['socketHooks']) & {'tcp_v4_connect','tcp_v6_connect'}}
        required_udp=udp_metadata['connectKeys'] | {(pid,seq) for pid,line,seq,*_ in udp_records
            if re.match(r'^connect\(\d+<UDP(?:v6)?:',line) and (pid,seq) in connect_keys}
        required_udp.difference_update(proven_tcp)
        object_evidence=reconcile_objects(kernel_capture,network_evidence,set(states),
                                          included if selected else set(states),connect_keys,required_udp,
                                          task_evidence=task_evidence)
        if object_evidence['verified']:
            # Complete object proof replaces only UDP descriptor inference.
            # Generic FD/io_uring, syscall decode and network checks remain.
            udp_issues=[]; udp_writes=[]
            from uring.network import CALLS
            seen_writes=set()
            for write in object_evidence['writes']:
                key=(write['pid'],write['sequence'])
                if write['sequence'] is not None and write['call'] in range(2,7) and key not in seen_writes:
                    seen_writes.add(key)
                    udp_writes.append((*key,CALLS[write['call']-1],write['connects']))
            eligible={pid:count for pid,count in register_holes.items()
                      if pid not in invalid_terminal_stops and terminal_at.get(pid,0)>terminal_stops[pid]}
            blocked_metadata={pid for pid,issues in ring_evidence['issuesByPid'].items() if issues}
            metadata_allowed={key for key,call in result_holes.items() if call=='close' and key[0] not in blocked_metadata}
            if classification_issues:eligible={};metadata_allowed=set()
            network_evidence=reconcile_network(kernel_capture,udp_records,eligible,set(states),ring_evidence,
                {pid:tgid(pid) for pid in states},parents,
                {pid for pid,item in states.items() if item['finished']} if not classification_issues else set(),
                set(event_keys)|{(pid,seq) for pid,seq,call,connects in udp_writes if connects},
                metadata_allowed=metadata_allowed, task_evidence=task_evidence, completed_peers=completed_peers)
            object_evidence=reconcile_objects(kernel_capture,network_evidence,set(states),
                                              included if selected else set(states),connect_keys,required_udp,
                                              task_evidence=task_evidence)
            exempt=object_evidence['exempt']
        udp_issues.extend(object_evidence['issues'])
        for write in object_evidence['writes']:
            if write['sequence'] is None:
                # Every unmatched object send is fatal, including unconnected
                # IP output and sends in otherwise invalid object evidence.
                ring_protocol=(write['layer']=='protocol' and write['pid'] is not None and any(
                    ring['creatorTgid']==tgid(write['pid']) for ring in ring_evidence['rings']))
                issue={'pid':write['pid'],'reason':('udp_io_uring_write_fd_unproven' if ring_protocol
                                                  else 'udp_socket_send_strace_unmatched')}
                if issue not in udp_issues:udp_issues.append(issue)
        if not kernel_capture.get('udpObjects'):
            udp_issues.extend({'pid':pid,'reason':'udp_socket_evidence_missing'} for pid in sorted({pid for pid,_ in legacy_exempt}))
        kernel_tcp={(operation['pid'],operation['sequence']) for operation in network_evidence['operationDiagnostics']
                    if set(operation['socketHooks']) & {'tcp_v4_connect','tcp_v6_connect'}}
        conflicts=exempt & kernel_tcp
        conflict_pids={pid for pid,_sequence in conflicts}
        for pid in sorted(conflict_pids):udp_issues.append({'pid':pid,'reason':'udp_kernel_tcp_connect_conflict'})
        exempt.difference_update(conflicts)
        network_evidence['metadataFields']=[item for item in network_evidence['metadataFields'] if item['pid'] not in conflict_pids]
        if task_evidence is not None:
            task_evidence.checkpoint(force=True)
        for evidence in network_evidence['resolved']:
            unparsed(evidence['pid'],'register_stub',-evidence['records'])
            gap_records.pop((evidence['pid'],terminal_stops[evidence['pid']]),None)
            evidence['straceRecordKinds']=terminal_shapes[evidence['pid']]
            if task_evidence is not None:
                task_evidence.note(task_evidence.resolution, evidence['pid'], 'registerResolutions', evidence['records'])
        for evidence in network_evidence['resultFields']:
            key=(evidence['pid'],evidence['sequence'])
            if key in result_holes:
                unparsed(evidence['pid'],'result',-1,result_holes[key])
                gap_records.pop(key,None)
        for evidence in network_evidence['metadataFields']:
            unparsed(evidence['pid'],'result',-1,'close')
            gap_records.pop((evidence['pid'],evidence['sequence']),None)
            if task_evidence is not None:
                task_evidence.note(task_evidence.resolution, evidence['pid'], 'closeResolutions', evidence['records'])

    elif legacy_exempt:
        udp_issues.extend({'pid':pid,'reason':'udp_socket_evidence_missing'} for pid in sorted({pid for pid,_ in legacy_exempt}))
    for pid, sequence, call, connects in udp_writes:
        if (pid, sequence) not in event_keys and connects:
            origin = event_keys.get(connects[-1])
            if origin:
                states[pid]['events'].append({**origin, 'pid': pid, 'process': states[pid]['process'],
                    'syscall': call, '_sequence': sequence, 'failed': True})

    raw_records={(pid,seq):line for pid,line,seq,*_ in udp_records}
    operation_diagnostics={(item['pid'],item['sequence']):item for item in
                           (network_evidence or {}).get('operationDiagnostics',[])}
    def descriptor_diagnostic(key):
        match=re.match(r'^\w+\(\s*(-?\d+)(?:<([^>]*)>)?',raw_records.get(key,''))
        label=match[2] if match and match[2] else ''
        kind=('tcp' if label.startswith(('TCP:','TCPv6:')) else
              'udp' if label.startswith(('UDP:','UDPv6:')) else
              'unix' if label.startswith('UNIX') else 'netlink' if label.startswith('NETLINK') else
              'file' if label.startswith('/') else 'other')
        return {'pid':key[0],'sequence':key[1],'fd':int(match[1]) if match else None,
                'straceSocketKind':kind,'kernel':operation_diagnostics.get(key)}

    network_issues=[{**issue,'record':redact_record(raw_records[issue['pid'],issue['sequence']])}
                    if (issue.get('pid'),issue.get('sequence')) in raw_records else issue
                    for issue in (network_evidence or {}).get('issues',[])]
    for pid, item in states.items():
        for event in item['events']:
            key = (pid, event.pop('_sequence'))
            event['udpAssociationOnly'] = event['syscall'] == 'connect' and key in exempt
            if event['udpAssociationOnly']: event['external'] = False
            if event['external']: event['socket'] = descriptor_diagnostic(key)['straceSocketKind']

    def strace_task(pid):
        kinds = dict(task_evidence.gaps.get(pid, {}))
        register_records = kinds.get('register-entry', 0) + kinds.get('register-resume', 0)
        terminal = terminal_at.get(pid)
        delimited = pid in terminal_stops and terminal is not None and terminal > terminal_stops[pid]
        task_evidence.strace_tasks.append(dict(tid=pid, tgid=tgid(pid), parentTid=parents.get(pid),
            forkEntrySequence=fork_at.get(pid), terminalSequence=terminal, gapCounts=kinds,
            terminalDelimited=delimited if register_records else None,
            exactStubSyntax=(delimited and pid not in invalid_terminal_stops
                             and register_records == register_holes[pid]) if register_records else None))

    def report(pids, scope):
        if scope == 'all' and task_evidence is not None:
            task_evidence.checkpoint(force=True)
        events = [event for pid in pids for event in states[pid]['events']]
        external = [event for event in events if event['external']]
        processes = []
        issues = classification_issues + [issue for issue in udp_issues if issue.get('pid') is None or issue['pid'] in pids] + ([issue for pid in pids for issue in ring_evidence['issuesByPid'].get(pid,[])]
            if ring_evidence is not None else [
                {'reason': 'unsupported_io_uring', 'pid': pid, 'syscall': call}
                for pid in sorted(pids) for call in states[pid]['io_uring']])
        issues += [{'reason':'unsupported_external_accept','pid':pid} for pid in pids
                   for _ in range(states[pid]['external_accepts'])]
        if network_evidence is not None:
            issues = [dict(issue) for issue in issues]
            for issue in network_issues:
                if issue.get('pid') is not None and issue['pid'] not in pids: continue
                # Preserve existing control counts while retaining every new
                # cause on the already-fatal per-task classification. This
                # never makes evidence eligible for register-hole resolution.
                existing = next((entry for entry in issues if issue.get('pid') is not None and
                    entry.get('pid') == issue['pid'] and entry['reason'] in
                    ('udp_io_uring_write_fd_unproven', 'io_uring_opcode_not_allowed')), None)
                if existing is not None:
                    existing.setdefault('kernelCorroboration', []).append(issue)
                else: issues.append(issue)
        resolutions = [evidence for evidence in (network_evidence or {}).get('resolved', []) if evidence['pid'] in pids]
        nonexecution = [evidence for evidence in (network_evidence or {}).get('notExecuted', []) if evidence['pid'] in pids]
        nonnetwork=[evidence for evidence in (network_evidence or {}).get('nonNetworkWrites',[]) if evidence['pid'] in pids]
        result_fields=[evidence for evidence in (network_evidence or {}).get('resultFields',[]) if evidence['pid'] in pids]
        metadata_fields=[evidence for evidence in (network_evidence or {}).get('metadataFields',[]) if evidence['pid'] in pids]
        blocking = {issue.get('pid') for issue in issues}
        shapes = [{'pid': pid, 'process': states[pid]['process'], 'sequence': at, 'record': redact_record(text)}
                  for (pid, at), text in sorted(gap_records.items(), key=lambda item: item[0][1])
                  if pid in pids or pid in blocking]
        # One unreconciled operation anywhere in the capture withholds every exact
        # gap resolution, so name those that this scope does not report itself.
        withheld = [dict(issue, process=states[issue['pid']]['process'] if issue.get('pid') in states else None)
                    for issue in network_issues + (object_evidence or {}).get('issues', [])
                    if issue.get('pid') is not None and issue['pid'] not in pids]
        external_diagnostics=[]
        for key,event in event_keys.items():
            if key[0] in pids and event['external']:
                external_diagnostics.append({**descriptor_diagnostic(key),'syscall':event['syscall'],
                    'udpWriteAssociations':[{**descriptor_diagnostic((pid,seq)),'syscall':call}
                        for pid,seq,call,connects in udp_writes if key in connects]})
        for pid in sorted(pids):
            item = states[pid]
            if scope == 'all' and task_evidence is not None:
                task_evidence.note(strace_task, pid)
            processes.append({'pid': pid, 'parentPid': parents.get(pid), 'process': item['process'],
                              'inScope': not selected or pid in included, 'root': pid in roots, 'finished': item['finished'],
                              'destinationAttempts': len(item['events']),
                              'externalAttempts': sum(event['external'] for event in item['events']),
                              'ioUringSyscalls': item['io_uring'],
                              'unparsedRecords': item['unparsed'],
                              'unparsedRecordKinds':dict(sorted(item['unparsed_kinds'].items()))})
        return {'schema': 'aelix-studio-host.outbound-audit/1', 'scope': scope,
                'traceFiles': len(paths), 'processCount': len(pids), 'rootPids': sorted(roots),
                'cloneRestartResults': sum(clone_restarts.get(pid, 0) for pid in pids),
                'cloneRestartResultsUnit': 'strace-restart-notices',
                'rootExecutables': [{'pid': pid, 'executable': root_executables[pid]} for pid in sorted(roots)],
                'destinationAttempts': len(events), 'externalAttempts': len(external),
                'udpConnectOnly': sum(event['udpAssociationOnly'] for event in events),
                'udpAssociations': [event for event in events if event['udpAssociationOnly']],
                'udpSocketObjects': ({'verified':object_evidence['verified'],
                    'objects':[obj for obj in object_evidence['objects'] if set(obj['actorPids']) & pids],
                    'probes':kernel_capture.get('udpObjectProbes'),
                    'signatureSha256':kernel_capture.get('udpObjectSignatureSha256'),
                    'lossChecks':kernel_capture.get('udpProbeLoss'),
                    'typedProbeDefinitions':kernel_capture.get('udpTypedProbeDefinitions'),
                    'rawTracepointSignatures':kernel_capture.get('rawTracepointSignatures'),
                    'rcuOffset':kernel_capture.get('udpSocketRcuOffset')}
                    if object_evidence is not None else {'verified':False}),
                'unparsedRecords': sum(states[pid]['unparsed'] for pid in pids) + len(issues),
                'classificationErrors': len(issues), 'classificationIssues': issues,
                'unparsedRecordShapes': shapes[:GAP_LIMIT], 'unparsedRecordShapeCount': len(shapes),
                'proofsWithheldOutsideScope': withheld[:GAP_LIMIT], 'proofsWithheldOutsideScopeCount': len(withheld),
                'kernelResolvedRecords': sum(evidence['records'] for evidence in resolutions),
                'kernelResolutions': resolutions,
                'kernelNotExecutedInvocations': len(nonexecution),
                'kernelNotExecuted': nonexecution,
                'kernelNonNetworkWriteInvocations':len(nonnetwork),
                'kernelNonNetworkWrites':nonnetwork,
                'kernelResolvedResultFields':len(result_fields),
                'kernelResultFields':result_fields,
                'kernelMetadataResolvedRecords':sum(evidence['records'] for evidence in metadata_fields),
                'kernelMetadataResolutions':metadata_fields,
                'externalOperationDiagnostics':external_diagnostics,
                'kernelNetwork': ({'recorded': kernel_capture.get('complete', False),
                    'eventCount': network_evidence['eventCount'],
                    'preEntrySignatureSha256': kernel_capture.get('preEntrySignatureSha256'),
                    'preEntryProbe': kernel_capture.get('preEntryProbe'),
                    'kernelBtfSha256': kernel_capture.get('kernelBtfSha256'),
                    'socketSymbols': kernel_capture.get('socketSymbols'),
                    'socketSignatureSha256': kernel_capture.get('socketSignatureSha256'),
                    'socketFamilySource': 'socket',
                    'socketFamilyField': 'socket.sk.__sk_common.skc_family',
                    'workerSignatureSha256': kernel_capture.get('workerSignatureSha256'),
                    'taskExitProbe':kernel_capture.get('taskExitProbe'),
                    'attachmentReadiness':kernel_capture.get('attachmentReadiness'),
                    'socketProbes': kernel_capture.get('socketProbes', []),
                    'fileWriteProbes': kernel_capture.get('fileWriteProbes', [])}
                    if network_evidence is not None else {'recorded': False}),
                'external': external, 'processes': processes,
                'ioUring': ({'recorded':kernel_capture.get('complete',False),'opcodeCounts':ring_evidence['selectedOpcodeCounts'] if scope=='selected-process-trees' else ring_evidence['opcodeCounts'],
                             'policy':'node-v24.11.0-libuv-explicit-file-and-epoll',
                             'capture':{k:kernel_capture.get(k) for k in ('complete','drained','drainState','programLoss','lostEvents','eventCount','namespaceInode','pidNamespaceVerified','root','kernelCounts','recordErrors','recorderExitCode','tool','toolVersion','kernel','tracepoints','formatSha256','programSha256','pidNumbersOffset','reason','diagnostics')},
                             'rings':[r for r in ring_evidence['rings'] if r['creatorPid'] in pids]}
                            if ring_evidence is not None else {'recorded':False})}

    whole = report(set(states), 'all')
    scoped = report(set(states) & included, 'selected-process-trees') if selected else whole
    if task_evidence is not None:
        measurement = task_evidence.note(task_evidence.result, kernel_capture, states, network_evidence,
                                         ring_evidence, object_evidence, force_check=True)
        if task_evidence.checkpoint(force=True):
            task_evidence.measurement = measurement
    return scoped, whole
