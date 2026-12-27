import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export type SpawnSpec = { command: string; args: string[]; env: Record<string, string>; cwd?: string };

export type ChildExit = { code: number | null; signal: NodeJS.Signals | null; failedToStart: boolean };

/** A running process, by its ID and its executable's name. */
export type ProcessEntry = { pid: number; name: string };

/** The part of a child process the helper uses. Tests supply their own. */
export type Child = {
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  write(text: string): void;
  end(): void;
  kill(signal: NodeJS.Signals): void;
  /** The child ended and nothing holds its output open any more. */
  exited: Promise<ChildExit>;
  /** The end of the child itself, whatever still holds its output open. */
  ownExit?: Promise<ChildExit>;
  /**
   * What still runs of the child once it ended, or undefined when nothing shows: the members
   * of the process group it led (POSIX; `childGroup`), and whether something that left that
   * group still holds its output open (then `processes` may be empty: it has no name here).
   * Asking signals nothing. A process that ended and was not reaped yet does not run. One that
   * left the group and closed the output does not show.
   */
  leftovers?(): Promise<Leftovers | undefined>;
};

export type Leftovers = { processes: ProcessEntry[] };

export type Spawn = (spec: SpawnSpec) => Child;

const run = promisify(execFile);

/** A running member of a process group. Its start, as the system writes it, tells it from a later one of its ID. */
type GroupMember = ProcessEntry & { started: string };

/** The members of a process group from `/proc`, as Linux has it even where `ps` is not installed. */
async function groupFromProc(group: number): Promise<GroupMember[]> {
  const members = await Promise.all(
    (await readdir('/proc'))
      .filter((name) => /^\d+$/.test(name))
      .map(async (pid): Promise<GroupMember | undefined> => {
        // `pid (name) state ppid pgrp …`: the name can hold spaces and parentheses itself.
        const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
        const end = stat.lastIndexOf(')');
        const fields = stat.slice(end + 2).split(' ');
        const [state, , pgrp] = fields;
        if (end < 0 || Number(pgrp) !== group || state === 'Z' || state === 'X') return undefined;
        // The name in `stat` is that of the main thread, which a program may set (`MainThread`).
        const program = await readlink(`/proc/${pid}/exe`).catch(() => '');
        const name = path.basename(program.replace(/ \(deleted\)$/, '')) || stat.slice(stat.indexOf('(') + 1, end);
        return { pid: Number(pid), name, started: fields[19] };
      })
  );
  return members.filter((member) => member !== undefined);
}

/** How long `ps` gets. It needs far less than a second; for one that hangs nothing waits longer. */
const PS_MS = 5000;

/** The members of a process group as `ps` lists them (macOS and the BSDs always have it). */
async function groupFromPs(group: number): Promise<GroupMember[]> {
  const { stdout } = await run('/bin/ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart=,ucomm='], {
    env: { LC_ALL: 'C', TZ: 'UTC0' },
    maxBuffer: 16 * 1024 * 1024,
    // Unlike `timeout`, this ends the call at once, also when `ps` itself cannot be ended.
    signal: AbortSignal.timeout(PS_MS),
  });
  return stdout.split('\n').flatMap((line) => {
    // The start is written as `Sat Dec 27 10:39:12 2026`.
    const [, pid, pgid, state, started, name] =
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*?)\s*$/.exec(line) ?? [];
    return Number(pgid) !== group || state.startsWith('Z') ? [] : [{ pid: Number(pid), name, started }];
  });
}

/**
 * The process group a child of this helper leads, by its ID.
 *
 * Once the child ended and was reaped, the system may give its ID to another process, whose
 * group has nothing to do with the child. It cannot while any member of the child's group lives.
 * So its members are read at that very moment (`end`), and after it the group counts as the
 * child's only while one of them, or one seen beside them since, is still there. A process that
 * joined after the end, and whose parent left again before anyone looked, is not recognized: a
 * group that cannot be told to be the child's is never named and never signalled.
 *
 * No clock has a say in that: in an LXC container `/proc/uptime` tells the container's time and
 * the start of a process the host's, and elsewhere the time of day can be set.
 *
 * Zombies are no members: signal 0 reaches them, and where nothing reaps them (a web host that
 * is PID 1 of a container) they stay.
 */
function childGroup(id: number) {
  const list = (): Promise<GroupMember[]> => (process.platform === 'linux' ? groupFromProc(id) : groupFromPs(id));
  const key = ({ pid, started }: GroupMember): string => `${String(pid)}@${started}`;
  let seen = new Set<string>();
  /** Once the child ended: whether its members at that moment were read (into `seen`). */
  let atEnd: Promise<boolean> | undefined;
  let signals: Promise<void> = Promise.resolve();
  const exists = (): boolean => {
    try {
      process.kill(-id, 0);
      return true;
    } catch {
      // ESRCH: no member left. EPERM: the ID names a group of another user, not ours.
      return false;
    }
  };
  /** Its running members, none once it is not the child's; undefined when that cannot be told. */
  const members = async (): Promise<ProcessEntry[] | undefined> => {
    const known = await atEnd;
    if (!exists()) return [];
    const listed = await list().catch((): undefined => undefined);
    if (!listed || known === false) return undefined;
    if (known && !listed.some((member) => seen.has(key(member)))) return [];
    seen = new Set(listed.map(key));
    return listed.map(({ pid, name }) => ({ pid, name }));
  };
  return {
    members,
    /** The child ended and was reaped just now: whoever is in the group at this moment is the child's. */
    end: (): void => {
      atEnd ??= !exists()
        ? Promise.resolve(true)
        : list().then(
            (listed) => {
              // One with that very ID got it from the system since: then all of these are its own.
              if (!listed.some(({ pid }) => pid === id)) seen = new Set(listed.map(key));
              return true;
            },
            () => false
          );
    },
    /** Signal the group. Throws when it is gone while the child was not reaped yet. */
    signal: (signal: NodeJS.Signals): void => {
      if (!atEnd) {
        process.kill(-id, signal);
        return;
      }
      // In the order they were asked for; each right after a look that says whose group it is.
      signals = signals.then(async () => {
        const left = await members();
        if (!left || left.length === 0) return;
        try {
          process.kill(-id, signal);
        } catch {
          // Its last member ended just now.
        }
      });
    },
  };
}

/**
 * Start a process from an argument vector, never through a shell.
 *
 * On POSIX the child leads its own process group, so stopping it also stops what it
 * started (native starts pip). Windows stops the direct child only.
 */
export const spawnChild: Spawn = (spec) => {
  const grouped = process.platform !== 'win32';
  const child = nodeSpawn(spec.command, spec.args, {
    env: spec.env,
    cwd: spec.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: grouped,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdin.on('error', () => {});
  const group = grouped && child.pid !== undefined ? childGroup(child.pid) : undefined;
  let failedToStart = false;
  let closed = false;
  const exited = new Promise<ChildExit>((resolve) => {
    child.once('error', () => {
      failedToStart = true;
      if (child.pid === undefined) resolve({ code: null, signal: null, failedToStart });
    });
    child.once('close', (code, signal) => {
      closed = true;
      resolve({ code, signal, failedToStart });
    });
  });
  const ownExit = new Promise<ChildExit>((resolve) => {
    child.once('exit', (code, signal) => {
      group?.end();
      resolve({ code, signal, failedToStart });
    });
  });
  return {
    onStdout: (listener) => child.stdout.on('data', listener),
    onStderr: (listener) => child.stderr.on('data', listener),
    write: (text) => {
      if (child.stdin.writable) child.stdin.write(text);
    },
    end: () => child.stdin.end(),
    ownExit,
    leftovers: async () => {
      if (child.pid === undefined) return undefined;
      const members = group ? await group.members() : [];
      return closed && members?.length === 0 ? undefined : { processes: members ?? [] };
    },
    kill: (signal) => {
      if (group) {
        try {
          group.signal(signal);
          return;
        } catch {
          // The group is already gone; fall through to the direct child.
        }
      }
      child.kill(signal);
    },
    exited,
  };
};

/** The installed Windows launcher holds a job for the child and all of its descendants. */
export function windowsChildSpawn(python: string, launcher: string): Spawn {
  return (spec) =>
    spawnChild({
      ...spec,
      command: python,
      args: ['-I', '-S', '-B', '-X', 'utf8', launcher, 'windows-child', spec.command, ...spec.args],
    });
}

/**
 * A character that ends an authority. Only the URI delimiters `/`, `?`, `#` and whitespace:
 * a password may hold a raw `"` or `\` (Git unescapes configuration values and prints the URL
 * as it is), so no other character may cut it short of its `@`.
 */
const AUTHORITY_END = /[\s/?#]/;
const SCHEME_CHARACTER = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
const PUBLIC_DIGEST = /^(?:sha256=[a-f0-9]{64}|sha384=[a-f0-9]{96}|sha512=[a-f0-9]{128})$/i;

/** Treat a query or fragment in any output token as sensitive unless the fragment is a digest. */
function redactUrlSuffix(token: string): string {
  const marker = token.search(/[?#]/);
  if (marker < 0 || marker === token.length - 1) return token;
  const fragment = token.indexOf('#', marker);
  const publicDigest = fragment >= 0 && PUBLIC_DIGEST.test(token.slice(fragment + 1));
  if (marker === fragment && publicDigest) return token;
  return token.slice(0, marker + 1) + '***' + (publicDigest ? token.slice(fragment) : '');
}

/**
 * Hide credentials, queries and fragments in URLs before tool output reaches a reply.
 * Git and pip print addresses as written, including signed download links.
 *
 * No list of allowed characters decides where a user part ends: RFC 3986 allows quotes,
 * parentheses and the other sub-delimiters in it, and output may hold a URL as written. After
 * `scheme://`, the authority runs to the first `/`, `?`, `#` or whitespace, or to the next URL,
 * or the end; everything before its last `@` is the user part. That is masked whole, except
 * that a plain SSH account name without a password (`ssh://git@host`) stays, since it says
 * which account was used. Also mask query and fragment values in whitespace-delimited
 * tokens, covering relative URLs and paths. Only a complete, public hash fragment stays.
 *
 * Fail-safe: ambiguous spans are masked; over-masking is accepted over leaking. Plain output
 * does not say where a URL ends, so text after it up to such a delimiter (a JSON field that
 * follows, say) can be masked with it.
 *
 * Linear in the text: each `://` is found once, its scheme is read backwards no further than
 * the previous one, and each authority is read forwards once.
 */
/**
 * `redactUrlCredentials`, after masking each of `secrets` (non-empty, without whitespace)
 * wherever it appears. Every occurrence of every secret is found in the text as given, and
 * overlapping or adjacent occurrences are masked as one span (`***`), so one secret that runs
 * into another leaves no part of either. One pass per secret over the text; nothing is
 * replaced before every match is known.
 */
export function masker(secrets: readonly string[]): (text: string) => string {
  const literal = [...new Set(secrets.filter((secret) => secret.length > 0 && !/\s/.test(secret)))];
  if (literal.length === 0) return redactUrlCredentials;
  return (text) => {
    // Keep one furthest end per start, even for many overlapping matches. Walk the
    // original offsets once, so masking one literal cannot expose part of another.
    let ends: Uint32Array | undefined;
    for (const secret of literal) {
      for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
        ends ??= new Uint32Array(text.length);
        ends[at] = Math.max(ends[at], at + secret.length);
      }
    }
    if (!ends) return redactUrlCredentials(text);
    let masked = '';
    let cursor = 0;
    for (let at = 0; at < ends.length; at++) {
      if (!ends[at]) continue;
      masked += text.slice(cursor, at) + '***';
      let end = ends[at];
      while (at + 1 < ends.length && at + 1 <= end) end = Math.max(end, ends[++at]);
      cursor = end;
    }
    masked += text.slice(cursor);
    return redactUrlCredentials(masked);
  };
}

export function redactUrlCredentials(text: string): string {
  const urls: { scheme: number; from: number }[] = [];
  for (let mark = text.indexOf('://'); mark >= 0; mark = text.indexOf('://', mark + 3)) {
    const floor = urls.length > 0 ? urls[urls.length - 1].from : 0;
    let scheme = mark;
    while (scheme > floor && SCHEME_CHARACTER.test(text[scheme - 1])) scheme -= 1;
    // A scheme starts with a letter.
    while (scheme < mark && !LETTER.test(text[scheme])) scheme += 1;
    if (scheme < mark) urls.push({ scheme, from: mark + 3 });
  }
  let masked = '';
  let cursor = 0;
  for (const [index, url] of urls.entries()) {
    if (url.scheme < cursor) continue;
    const bound = urls[index + 1]?.scheme ?? text.length;
    let end = url.from;
    while (end < bound && !AUTHORITY_END.test(text[end])) end += 1;
    const authority = text.slice(url.from, end);
    const at = authority.lastIndexOf('@');
    const keep = /^(?:git\+)?ssh$/i.test(text.slice(url.scheme, url.from - 3)) && !authority.slice(0, at).includes(':');
    masked += text.slice(cursor, url.from) + (at < 0 || keep ? authority : '***' + authority.slice(at));
    cursor = end;
  }
  return (masked + text.slice(cursor)).replace(/\S+/g, redactUrlSuffix);
}

/** Whitespace as `\s` matches it, by character code. */
function isWhitespace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** Index of the last whitespace in `text`, or -1; scans backwards once. */
function lastWhitespace(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) if (isWhitespace(text.charCodeAt(index))) return index;
  return -1;
}

/** One stream feeding an `OutputTail`. */
export type TailStream = { push(chunk: string): void };

/**
 * Keeps the end of a stream of text, cut at a character boundary.
 *
 * With `redact`, text is masked before anything of it is cut, so a cut can never leave the
 * rest of a secret that no longer looks like one. A URL holds no whitespace, so each stream
 * keeps its text after the last whitespace open until more arrives: a URL split across
 * chunks, or by another stream's output between them, is masked whole. A run without any
 * whitespace longer than `window` is not kept, however the chunks fall: it is replaced by
 * one marker. Work is linear in what is pushed: only new text is searched for whitespace, and
 * runs are measured in one pass.
 */
export class OutputTail {
  private text = '';
  private readonly streams: { open: string; dropping: boolean }[] = [];
  private readonly fallback: TailStream;
  constructor(
    private readonly limit: number,
    private readonly redact?: (text: string) => string,
    private readonly window = 64 * 1024
  ) {
    this.fallback = this.stream();
  }

  /** A stream of its own: its open end is never mixed with another stream's. */
  stream(): TailStream {
    const state = { open: '', dropping: false };
    this.streams.push(state);
    return {
      push: (chunk) => {
        if (!this.redact) {
          this.keep(chunk);
          return;
        }
        let rest = chunk;
        if (state.dropping) {
          const boundary = rest.search(/\s/);
          if (boundary < 0) return;
          state.dropping = false;
          rest = rest.slice(boundary);
        }
        // The last whitespace of the new text: what ends there is complete, since no URL goes on
        // across it. Only the new text is searched, never what is held back again.
        const last = lastWhitespace(rest);
        if (last < 0) state.open += rest;
        else {
          this.keep(this.redact(this.capped(state.open + rest.slice(0, last + 1))));
          state.open = rest.slice(last + 1);
        }
        if (state.open.length > this.window) {
          this.keep('[…]');
          state.open = '';
          state.dropping = true;
        }
      },
    };
  }

  push(chunk: string): void {
    this.fallback.push(chunk);
  }

  /** Every run without whitespace longer than the window, as one marker. One pass, no regex. */
  private capped(text: string): string {
    let result = '';
    let run = 0;
    for (let index = 0; index <= text.length; index += 1) {
      if (index < text.length && !isWhitespace(text.charCodeAt(index))) continue;
      result += index - run > this.window ? '[…]' : text.slice(run, index);
      if (index < text.length) result += text[index];
      run = index + 1;
    }
    return result;
  }

  private keep(text: string): void {
    this.text = (this.text + text).slice(-this.limit);
  }

  toString(): string {
    if (!this.redact) return this.text;
    const open = this.streams.map((state) => this.redact?.(this.capped(state.open)) ?? '').join('');
    return (this.text + open).slice(-this.limit);
  }
}

export type RunOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  /** How much of the combined output to keep. */
  tailLimit?: number;
  /**
   * Mask sensitive URL parts (`redactUrlCredentials`) of `output` before it is cut to its tail.
   * `stdout` stays as the child wrote it: it is read by the helper's logic, never shown.
   */
  redact?: boolean;
  /**
   * With `redact`: texts masked wherever they appear, inside a URL or not (a relay token in its
   * forms, say). Each must hold no whitespace: masking runs on text up to whitespace, so a
   * secret split across chunks is still masked whole.
   */
  secrets?: readonly string[];
  /**
   * With `redact`: a further mask applied with the credential masking, before the output is
   * cut to its tail (the home directory and user name of a terminal CLI's output, say).
   */
  mask?: (text: string) => string;
  /** Written to the child once it has started. The input stays open until `closeInput` says so. */
  input?: string;
  /**
   * Called per complete stdout line; return true to close the input and let the child finish.
   * `write` sends the child more input while it stays open, for a conversation of requests.
   */
  closeInput?: (line: string, write: (text: string) => void) => boolean;
  /** How long a stopped child gets before it is killed. */
  graceMs?: number;
  /**
   * How long the child's output may stay open once the child itself ended (and, when it was
   * stopped, `graceMs` passed). A process it started can hold that output for as long as it
   * likes; without this the run waits for it, unless it was stopped (`STOPPED_CLOSE_MS`). With
   * it the run ends, and `Child.leftovers` says what still runs.
   */
  closeMs?: number;
  /**
   * After a stop, end what is left of the child's own group too: a member that outlives
   * SIGTERM gets the rest of `graceMs`, then SIGKILL, also when the child itself is gone and
   * its output closed. Without this such a member stays. Nothing outside that group is signalled.
   */
  endGroup?: boolean;
  /** Longest stdout line `closeInput` waits for; a child that exceeds it is stopped. */
  lineLimit?: number;
};

export type RunResult = {
  code: number | null;
  /** The end of stdout and stderr, in arrival order. */
  output: string;
  /**
   * The end of stdout alone, unmasked, for answers a warning on stderr must not change. Never
   * part of a reply: a mask must not change what an answer says (a commit that holds a masked
   * text, say).
   */
  stdout: string;
  timedOut: boolean;
  cancelled: boolean;
  failedToStart: boolean;
  /** `closeInput` threw: the conversation was ended there and the child stopped. */
  listenerFailed?: boolean;
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `closeMs` of a stopped run that sets none: no run goes on without end once it was stopped. */
const STOPPED_CLOSE_MS = 3000;

/** `RunOptions.endGroup`: the group of a stopped child has until `deadline`, then SIGKILL. */
async function endGroup(child: Child, deadline: number): Promise<void> {
  const members = async (): Promise<number> => (await child.leftovers?.())?.processes.length ?? 0;
  while ((await members()) > 0) {
    if (performance.now() >= deadline) {
      child.kill('SIGKILL');
      // oxlint-disable-next-line no-await-in-loop -- the system needs a moment to end them
      for (let round = 0; round < 40 && (await members()) > 0; round += 1) await delay(50);
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- looked at again until the grace is over
    await delay(50);
  }
}

/**
 * Run a child to its end. A timeout or an abort stops it (SIGTERM, then SIGKILL) and
 * still waits for the exit, so nothing is left writing when the caller cleans up. What outlives
 * even that (a process it started that could not be told to be its own, a system call that never
 * returns) keeps a stopped run no longer than `closeMs` past its grace.
 */
export async function runToExit(spawn: Spawn, spec: SpawnSpec, options: RunOptions): Promise<RunResult> {
  const credentials = options.redact ? masker(options.secrets ?? []) : undefined;
  const { mask } = options;
  const redact = credentials && mask ? (text: string) => mask(credentials(text)) : credentials;
  const tail = new OutputTail(options.tailLimit ?? 4096, redact);
  const answer = new OutputTail(options.tailLimit ?? 4096);
  const [stdout, stderr] = [tail.stream(), tail.stream()];
  if (options.signal?.aborted)
    return { code: null, output: '', stdout: '', timedOut: false, cancelled: true, failedToStart: false };
  const child = spawn(spec);
  let timedOut = false;
  let cancelled = false;
  let listenerFailed = false;
  const { closeMs, graceMs = 2000 } = options;
  let killer: ReturnType<typeof setTimeout> | undefined;
  /** When a stopped child's grace is over. */
  let graceEnds: number | undefined;
  /** The child's own end, whatever still holds its output open, and when that was. */
  let own: { exit: ChildExit; at: number } | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;
  let abandon: (exit: ChildExit) => void = () => {};
  const abandoned = new Promise<ChildExit>((resolve) => {
    abandon = resolve;
  });
  /** The run ended: what may still come of its child counts for nothing. */
  let over = false;
  /** End the run once its time is up. Looked at when the child ends, when it is stopped, and then. */
  const giveUp = (): void => {
    if (over) return;
    clearTimeout(closing);
    const since = graceEnds === undefined ? own?.at : Math.max(graceEnds, own?.at ?? 0);
    const wait = closeMs ?? (graceEnds === undefined ? undefined : STOPPED_CLOSE_MS);
    if (since === undefined || wait === undefined) return;
    const left = since + wait - performance.now();
    if (left > 0) closing = setTimeout(giveUp, left);
    else abandon(own?.exit ?? { code: null, signal: null, failedToStart: false });
  };
  void child.ownExit?.then((exit) => {
    own = { exit, at: performance.now() };
    giveUp();
  });
  const stop = (): void => {
    child.end();
    child.kill('SIGTERM');
    graceEnds ??= performance.now() + graceMs;
    killer ??= setTimeout(() => child.kill('SIGKILL'), graceMs);
    giveUp();
  };
  const deadline = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  const abort = (): void => {
    cancelled = true;
    stop();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  let pending = '';
  let inputOpen = true;
  child.onStdout((chunk) => {
    stdout.push(chunk);
    answer.push(chunk);
    if (over || !options.closeInput || !inputOpen) return;
    pending += chunk;
    let end: number;
    while (inputOpen && (end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let close: boolean;
      try {
        close = options.closeInput(line, (text) => child.write(text));
      } catch {
        // A listener that throws must not take the process down with an uncaught error: the
        // conversation is over, and the child is stopped as for a line too long.
        close = true;
        listenerFailed = true;
        stop();
      }
      if (close) {
        inputOpen = false;
        child.end();
      }
    }
    if (inputOpen && pending.length > (options.lineLimit ?? 8 * 1024 * 1024)) {
      // No answer is this long: stop listening and stop the child.
      inputOpen = false;
      pending = '';
      stop();
    }
  });
  child.onStderr((chunk) => stderr.push(chunk));
  if (options.input !== undefined) child.write(options.input);
  if (!options.closeInput) child.end();
  try {
    const exit = await Promise.race([child.exited, abandoned]);
    if (options.endGroup && graceEnds !== undefined) {
      clearTimeout(killer);
      await endGroup(child, graceEnds);
    }
    return {
      ...(listenerFailed ? { listenerFailed } : {}),
      code: exit.code,
      output: tail.toString(),
      stdout: answer.toString(),
      timedOut,
      cancelled,
      failedToStart: exit.failedToStart,
    };
  } finally {
    over = true;
    clearTimeout(deadline);
    clearTimeout(killer);
    clearTimeout(closing);
    options.signal?.removeEventListener('abort', abort);
  }
}
