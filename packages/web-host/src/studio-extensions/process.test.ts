import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scriptedSpawn } from '../../tests/fixtures/extensionRuntime';
import { masker, OutputTail, redactUrlCredentials, runToExit, spawnChild, type Child, type Spawn } from './process';

/** What `/proc/uptime` says instead: that of an LXC container tells another time than the starts of processes. */
const uptime = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const read = (...args: Parameters<typeof actual.readFileSync>) =>
    (args[0] === '/proc/uptime' ? uptime.text : undefined) ?? actual.readFileSync(...args);
  return { ...actual, readFileSync: read };
});

/** A `/bin/ps` that does not end. */
const ps = vi.hoisted(() => ({ hangs: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const listing = (file: string, args: string[], options: object) =>
    ps.hangs && file === '/bin/ps' ? run('/bin/sleep', ['60'], options) : run(file, args, options);
  return { ...actual, execFile: Object.assign(() => {}, { [promisify.custom]: listing }) };
});

const SPEC = { command: 'python', args: ['-I'], env: {} };

describe('output tail', () => {
  it('keeps only the end of what was pushed', () => {
    const tail = new OutputTail(5);
    tail.push('abc');
    tail.push('defgh');
    expect(tail.toString()).toBe('defgh');
  });
});

describe('masking credentials in output', () => {
  const URL_TEXT = 'https://alice-user:S3CRETPW@git.example.com/o/r.git';
  const SECRETS = ['alice-user', 'S3CRETPW'];
  /** No piece of a secret three characters or longer may survive. */
  const leaks = (text: string): string[] =>
    SECRETS.flatMap((secret) =>
      Array.from({ length: secret.length - 2 }, (_, start) => secret.slice(start, start + 3)).filter((piece) =>
        text.includes(piece)
      )
    );
  const before = 'fatal: unable to access ';
  const after = ': Could not resolve host\n';
  const whole = before + "'" + URL_TEXT + "'" + after;
  const urlStart = before.length + 1;

  it('masks the whole user part, and keeps only an SSH account name without a password', () => {
    expect(redactUrlCredentials(whole)).toBe(before + "'https://***@git.example.com/o/r.git'" + after);
    expect(redactUrlCredentials('ssh://git@host/x ssh://git:pw@host/y git+https://t@h/z')).toBe(
      'ssh://git@host/x ssh://***@host/y git+https://***@h/z'
    );
  });

  // RFC 3986 3.2.1: userinfo = *( unreserved / pct-encoded / sub-delims / ":" )
  const SUB_DELIMS = [..."!$&'()*+,;="];
  const userinfoCases: [string, string, string][] = [
    ...SUB_DELIMS.map((mark): [string, string, string] => [
      `the sub-delimiter ${mark}`,
      `fatal: 'https://alice-user:S3C${mark}RETPW@git.example.com/o/r.git' failed`,
      "fatal: 'https://***@git.example.com/o/r.git' failed",
    ]),
    [
      'a percent-encoded @',
      'remote: https://alice-user:S3C%40RETPW@git.example.com/x',
      'remote: https://***@git.example.com/x',
    ],
    [
      'a quote in a URL without a path',
      "fatal: 'https://alice-user:S3C'RETPW@git.example.com'",
      "fatal: 'https://***@git.example.com'",
    ],
    ...['"', '\\'].flatMap((mark): [string, string, string][] => [
      [
        `a raw ${mark} in a quoted URL`,
        `fatal: clone of 'https://alice-user:S3C${mark}RETPW@git.example.com/o/r.git' failed`,
        "fatal: clone of 'https://***@git.example.com/o/r.git' failed",
      ],
      [
        `a raw ${mark} in an unquoted URL`,
        `fatal: clone of https://alice-user:S3C${mark}RETPW@git.example.com/o/r.git failed`,
        'fatal: clone of https://***@git.example.com/o/r.git failed',
      ],
      [
        `a raw ${mark} in a URL without a path`,
        `remote https://alice-user:S3C${mark}RETPW@git.example.com`,
        'remote https://***@git.example.com',
      ],
    ]),
    [
      'two URLs without whitespace between them',
      'a=https://alice-user:S3CRETPW@h1,b=ssh://alice-user:S3CRETPW@h2/x',
      'a=https://***@h1,b=ssh://***@h2/x',
    ],
  ];

  it('masks an ambiguous span rather than leak: JSON after a URL may be masked with it', () => {
    // Fail-safe: plain output does not say where a URL ends.
    const plain = JSON.stringify({ endpoint: 'https://packages.example.invalid', contact: 'ops@example.invalid' });
    expect(redactUrlCredentials(plain)).toBe('{"endpoint":"https://***@example.invalid"}');
    const secret = JSON.stringify({ remote: 'https://u:S3CRETPW@host.example', note: 'a@b' });
    expect(leaks(redactUrlCredentials(secret))).toEqual([]);
    expect(redactUrlCredentials(secret)).toBe('{"remote":"https://***@b"}');
  });

  it.each(userinfoCases)('masks a user part with %s', (_case, text, expected) => {
    expect(redactUrlCredentials(text)).toBe(expected);
  });

  it.each(userinfoCases)('masks a user part with %s split across chunks at any point', (_case, text, expected) => {
    for (let split = 0; split <= text.length; split += 1) {
      const tail = new OutputTail(4096, redactUrlCredentials);
      tail.push(text.slice(0, split));
      tail.push(text.slice(split));
      expect([split, tail.toString()]).toEqual([split, expected]);
      expect(leaks(tail.toString())).toEqual([]);
    }
  });

  it('masks before cutting, wherever the cut lands inside the address', () => {
    for (let offset = 0; offset <= URL_TEXT.length; offset += 1) {
      const tail = new OutputTail(whole.length - (urlStart + offset), redactUrlCredentials);
      tail.push(whole);
      expect([offset, leaks(tail.toString())]).toEqual([offset, []]);
    }
  });

  it('masks an address split across chunks at any point, with any cut', () => {
    for (let split = urlStart; split <= urlStart + URL_TEXT.length; split += 1)
      for (const limit of [8, 20, 40, whole.length]) {
        const tail = new OutputTail(limit, redactUrlCredentials);
        tail.push(whole.slice(0, split));
        tail.push(whole.slice(split));
        expect([split, limit, leaks(tail.toString())]).toEqual([split, limit, []]);
      }
  });

  it('masks an address that another stream interrupts', () => {
    const tail = new OutputTail(4096, redactUrlCredentials);
    const [stdout, stderr] = [tail.stream(), tail.stream()];
    stdout.push('clone of ' + URL_TEXT.slice(0, 22));
    stderr.push('warning: interleaved\n');
    stdout.push(URL_TEXT.slice(22) + ' failed\n');
    expect(leaks(tail.toString())).toEqual([]);
    expect(tail.toString()).toContain('https://***@git.example.com/o/r.git failed');
  });

  it('drops a run without whitespace longer than its window up to the run end', () => {
    const tail = new OutputTail(4096, redactUrlCredentials, 16);
    tail.push('start ' + 'x'.repeat(20) + URL_TEXT.slice(0, 10));
    tail.push(URL_TEXT.slice(10) + ' end');
    expect(leaks(tail.toString())).toEqual([]);
    expect(tail.toString()).toBe('start […] end');
  });

  it('caps an over-long run the same way however the chunks fall', () => {
    const text = 'start ' + 'x'.repeat(30) + URL_TEXT + ' middle ' + 'y'.repeat(17) + ' end';
    const expected = 'start […] middle […] end';
    const pushed = (chunks: string[]): string => {
      const tail = new OutputTail(4096, redactUrlCredentials, 16);
      for (const chunk of chunks) tail.push(chunk);
      return tail.toString();
    };
    // One chunk, which also puts the delimiter in the same chunk as the long run.
    expect(pushed([text])).toBe(expected);
    // Every character on its own.
    expect(pushed([...text])).toBe(expected);
    // Every two-way split.
    for (let split = 0; split <= text.length; split += 1)
      expect([split, pushed([text.slice(0, split), text.slice(split)])]).toEqual([split, expected]);
    // A run exactly as long as the window stays.
    expect(pushed(['a ' + 'z'.repeat(16) + ' b'])).toBe('a ' + 'z'.repeat(16) + ' b');
  });

  /** Wall-clock time of `work`, in milliseconds. */
  const elapsed = (work: () => void): number => {
    const start = performance.now();
    work();
    return performance.now() - start;
  };
  /**
   * Linear-time checks without a tight clock. Each input is sized so that a quadratic path
   * (rescanning or backtracking from every position) takes tens of seconds or more, while a
   * linear pass takes milliseconds; a 2-second bound tells them apart with room for a loaded
   * CI runner. Each of the three paths the masking once had is caught by one of these:
   * the cap regex by the cap boundary, the per-position scheme regex by dense scheme
   * characters, and rescanning the held-back text by the character-by-character stream.
   */
  const BOUND_MS = 2000;
  const MIB = 1024 * 1024;

  it.each([65_536, 65_537])('keeps a %i-character token by the cap in linear time, whole or split', (length) => {
    // A run just at the cap is where a "longer than the cap" regex backtracks from every position.
    const text = 'start ' + 'x'.repeat(length) + ' end\n';
    const expected = length > 65_536 ? 'start […] end\n' : text;
    for (const [name, chunks] of [
      ['one chunk', [text]],
      ['two chunks', [text.slice(0, 40_000), text.slice(40_000)]],
    ] as [string, string[]][]) {
      let result = '';
      const time = elapsed(() => {
        const tail = new OutputTail(70_000, redactUrlCredentials);
        for (const chunk of chunks) tail.push(chunk);
        result = tail.toString();
      });
      expect([name, result === expected]).toEqual([name, true]);
      expect([name, time < BOUND_MS]).toEqual([name, true]);
    }
  });

  it('masks overlapping secrets as one span, across chunks and the tail boundary', async () => {
    // Two secrets that overlap ("…CDEF" and "CDEFGH…"), printed in pieces that split them.
    const secrets = ['abcdCDEF', 'CDEFghij'];
    const script = `for (const part of ['x abcdCD', 'EFghij y abcd', 'CDEFghij\\n']) process.stdout.write(part);`;
    const result = await runToExit(
      spawnChild,
      { command: process.execPath, args: ['-e', script], env: { PATH: process.env.PATH ?? '' } },
      { timeoutMs: 20_000, redact: true, secrets, tailLimit: 12 }
    );
    expect(result.output).not.toMatch(/abcd|CDEF|ghij/);
    // The answer is read as written: a mask never changes what logic reads.
    expect(result.stdout).toContain('CDEFghij');
  });

  it('masks and caps a 1 MiB token in linear time, in one chunk, split, and in small pieces', () => {
    const text = 'start ' + 'x'.repeat(MIB) + ' end\n';
    const pieces = Array.from({ length: Math.ceil(text.length / 4096) }, (_, i) =>
      text.slice(i * 4096, (i + 1) * 4096)
    );
    const splittings: [string, string[]][] = [
      ['one chunk', [text]],
      ['two chunks', [text.slice(0, MIB / 2), text.slice(MIB / 2)]],
      ['4 KiB chunks', pieces],
    ];
    for (const [name, chunks] of splittings) {
      let result = '';
      const time = elapsed(() => {
        const tail = new OutputTail(4096, redactUrlCredentials);
        for (const chunk of chunks) tail.push(chunk);
        result = tail.toString();
      });
      expect([name, result]).toEqual([name, 'start […] end\n']);
      expect([name, time < BOUND_MS]).toEqual([name, true]);
    }
  });

  it('keeps a character-by-character stream linear', () => {
    // Runs just under the cap, one character at a time: rescanning what is held back on each
    // push reads up to the whole run again for every character. That is bounded by the cap, so
    // it grows with pushes times the cap; about 4 MiB of pushes makes it seconds, a linear
    // pass a fraction of one.
    const text = Array.from({ length: 64 }, () => 'x'.repeat(65_000)).join(' ') + ' done';
    const time = elapsed(() => {
      const tail = new OutputTail(4096, redactUrlCredentials);
      for (const character of text) tail.push(character);
      tail.toString();
    });
    expect(time).toBeLessThan(BOUND_MS);
  });

  it.each([
    // A word boundary at every other character: a scheme regex would scan to the end from each.
    ['dense scheme characters', 'a.'.repeat(MIB / 8)],
    ['dense separators', 'a://'.repeat(MIB / 4)],
    ['many addresses', 'https://u:p@h/ '.repeat(MIB / 16)],
    ['one long authority', 'https://' + 'u'.repeat(MIB) + '@h'],
  ])('masks %s in linear time', (_case, text) => {
    expect(elapsed(() => redactUrlCredentials(text))).toBeLessThan(BOUND_MS);
  });

  it('masks signed query and fragment across chunks, including nested URLs', () => {
    const text =
      'get https://h/file?inside=https://inner/x?secret=nested&sig=private#hidden and https://h/file#hash end';
    const expected = 'get https://h/file?*** and https://h/file#*** end';
    for (let split = 1; split < text.length; split += 1) {
      const tail = new OutputTail(4096, redactUrlCredentials);
      tail.push(text.slice(0, split));
      tail.push(text.slice(split));
      expect(tail.toString()).toBe(expected);
    }
  });

  it.each(['../files/pkg.whl', '/files/pkg.whl', 'pkg.whl', 'C:\\files\\pkg.whl'])(
    'masks a signed query on the path-like token %s',
    (file) => {
      expect(redactUrlCredentials(`failed at ${file}?X-Amz-Signature=hidden#fragment end`)).toBe(
        `failed at ${file}?*** end`
      );
    }
  );

  it('preserves a complete public digest and masks a fragment with additional fields', () => {
    const digest = 'ab'.repeat(32);
    expect(redactUrlCredentials(`../pkg.whl?sig=hidden#sha256=${digest} https://h/pkg.whl#sha256=${digest}`)).toBe(
      `../pkg.whl?***#sha256=${digest} https://h/pkg.whl#sha256=${digest}`
    );
    expect(redactUrlCredentials(`pkg.whl#sha256=${digest}&token=hidden pkg.whl#sha256=hidden`)).toBe(
      'pkg.whl#*** pkg.whl#***'
    );
  });

  it('masks what a real child prints in pieces before the result is cut', async () => {
    const script =
      'const [a, b] = [process.argv[1].slice(0, 30), process.argv[1].slice(30)];' +
      'process.stderr.write("fatal: " + a); setTimeout(() => process.stderr.write(b + " end\\n"), 50);';
    const result = await runToExit(
      spawnChild,
      { command: process.execPath, args: ['-e', script, URL_TEXT], env: {} },
      { timeoutMs: 10_000, tailLimit: 30, redact: true }
    );
    expect(leaks(result.output)).toEqual([]);
    expect(result.output).toBe('*@git.example.com/o/r.git end\n');
  });
});

describe('masking the relay token of a change in output', () => {
  const token = '0123456789abcdef'.repeat(4);
  // As is, with every byte escaped (the relay's percent form of a hex token), and in the Basic value.
  const escaped = [...token].map((char) => '%' + char.charCodeAt(0).toString(16)).join('');
  const forms = [token, escaped, Buffer.from(`run:${token}`).toString('base64')];
  const secrets = [...forms, Buffer.from('ops:p@ss').toString('base64')];

  it('masks three distinct forms of the token', () => {
    expect(new Set(forms).size).toBe(3);
  });

  it.each([
    ['as is', `debug: token=${token} sent`],
    ['percent-escaped outside a URL', `debug: user=run%3A${escaped}`],
    ['in an error', `ProxyError: 407 for run:${token}`],
    ['in a Basic header', `> Proxy-Authorization: Basic ${forms[2]}\n`],
    ['in the user part of a URL', `via http://run:${token}@127.0.0.1:50123/`],
    ['the Basic value of the user credentials', `echo: Basic ${secrets[3]}`],
  ])('hides it %s', (_case, text) => {
    const masked = masker(secrets)(text);
    for (const secret of secrets) expect(masked).not.toContain(secret);
    expect(masked).toContain('***');
  });

  it('hides it however the chunks fall, on either stream, and in what a run reports', async () => {
    const text = `x Proxy-Authorization: Basic ${forms[2]} token=${token} escaped=${escaped} end\n`;
    for (let cut = 1; cut < text.length; cut += 7) {
      const tail = new OutputTail(4096, masker(secrets));
      const [one, two] = [tail.stream(), tail.stream()];
      one.push(text.slice(0, cut));
      two.push('other ');
      one.push(text.slice(cut));
      for (const secret of secrets) expect(tail.toString()).not.toContain(secret);
    }
    const spawn = scriptedSpawn((_spec, child) => {
      child.print(text.slice(0, 40));
      child.complain(text.slice(40));
      child.exit(1);
    });
    const result = await runToExit(spawn, SPEC, { timeoutMs: 1000, redact: true, secrets });
    for (const secret of secrets) {
      expect(result.output).not.toContain(secret);
      expect(result.stdout).not.toContain(secret);
    }
  });

  it('ignores secrets that are empty or hold whitespace, and masks nothing without redact', async () => {
    expect(masker(['', 'a b'])('a b and more')).toBe('a b and more');
    const spawn = scriptedSpawn((_spec, child) => {
      child.print(token);
      child.exit(0);
    });
    expect((await runToExit(spawn, SPEC, { timeoutMs: 1000, secrets })).output).toBe(token);
  });
});

describe('running a child to its end', () => {
  it('returns the exit code and the combined end of both streams', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('out ');
      child.complain('err');
      child.exit(3);
    });
    expect(await runToExit(spawn, SPEC, { timeoutMs: 1000 })).toEqual({
      code: 3,
      output: 'out err',
      stdout: 'out ',
      timedOut: false,
      cancelled: false,
      failedToStart: false,
    });
    expect(spawn.children[0].ended).toBe(true);
  });

  it('stops a child that outlives its timeout and escalates when it ignores the first signal', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.onKill = (signal) => {
        if (signal === 'SIGKILL') child.exit(null, signal);
      };
    });
    const result = await runToExit(spawn, SPEC, { timeoutMs: 10, graceMs: 10 });
    expect(result).toMatchObject({ code: null, timedOut: true, cancelled: false });
    expect(spawn.children[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('ends a stopped run a fixed time after its grace, also when nothing of it ends', async () => {
    vi.useFakeTimers();
    try {
      const spawn = scriptedSpawn((_spec, child) => {
        child.onKill = () => {};
      });
      const ended = vi.fn();
      void runToExit(spawn, SPEC, { timeoutMs: 1000, graceMs: 2000 }).then(ended);
      await vi.advanceTimersByTimeAsync(5900);
      expect(spawn.children[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(ended).toHaveBeenCalledWith(expect.objectContaining({ code: null, timedOut: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the child when the caller aborts', async () => {
    const controller = new AbortController();
    const spawn = scriptedSpawn(() => controller.abort());
    const result = await runToExit(spawn, SPEC, { timeoutMs: 1000, signal: controller.signal });
    expect(result).toMatchObject({ cancelled: true, timedOut: false });
    expect(spawn.children[0].signals).toEqual(['SIGTERM']);
  });

  it('starts nothing when the caller already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const spawn = scriptedSpawn(() => {});
    expect(await runToExit(spawn, SPEC, { timeoutMs: 1000, signal: controller.signal })).toMatchObject({
      cancelled: true,
    });
    expect(spawn.calls).toEqual([]);
  });

  it('keeps the input open until a line says the conversation is over', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.onEnd = () => child.exit(0);
      child.onInput = () => {
        child.print('first li');
        child.print('ne\nanswer\ntrailing\n');
      };
    });
    const seen: string[] = [];
    const result = await runToExit(spawn, SPEC, {
      timeoutMs: 1000,
      input: 'question\n',
      closeInput: (line) => {
        seen.push(line);
        return line === 'answer';
      },
    });
    expect(result.code).toBe(0);
    expect(spawn.children[0].written).toEqual(['question\n']);
    expect(seen).toEqual(['first line', 'answer']);
  });

  it('stops a child that floods its output without ever ending a line', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('x'.repeat(40));
      child.print('x'.repeat(40));
    });
    const result = await runToExit(spawn, SPEC, { timeoutMs: 1000, closeInput: () => true, lineLimit: 64 });
    expect(result).toMatchObject({ code: null, timedOut: false, cancelled: false });
    expect(spawn.children[0].signals).toEqual(['SIGTERM']);
  });

  it('ends the conversation and stops the child when a line listener throws', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.onInput = () => child.print('null\n');
    });
    const result = await runToExit(spawn, SPEC, {
      timeoutMs: 1000,
      input: 'question\n',
      closeInput: (line) => (JSON.parse(line) as { id: string }).id === 'x',
    });
    expect(result).toMatchObject({ timedOut: false, cancelled: false, listenerFailed: true });
    expect(spawn.children[0].signals[0]).toBe('SIGTERM');
    expect(spawn.children[0].ended).toBe(true);
  });

  it('masks with the caller mask before the output is cut to its tail', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print(`/home/alice/${'b'.repeat(20)}\n`);
      child.exit(1);
    });
    const result = await runToExit(spawn, SPEC, {
      timeoutMs: 1000,
      tailLimit: 23,
      redact: true,
      mask: (text) => text.replaceAll('/home/alice', '~'),
    });
    expect(result.output).toBe(`~/${'b'.repeat(20)}\n`);
  });

  it('reports a command that could not be started', async () => {
    const spawn = scriptedSpawn((_spec, child) => child.exit(null, null, true));
    expect(await runToExit(spawn, SPEC, { timeoutMs: 1000 })).toMatchObject({ code: null, failedToStart: true });
  });
});

describe('starting a real process', () => {
  // Windows cannot start a process without these; nothing else of this process is passed on.
  const SYSTEM = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        /^(SystemRoot|SystemDrive|windir)$/i.test(entry[0]) && entry[1] !== undefined
    )
  );
  const node = (script: string, ...rest: string[]) => ({
    command: process.execPath,
    args: ['-e', script, ...rest],
    env: SYSTEM,
  });

  /** `spawnChild`, keeping the child so a test can ask it what is left of it. */
  const keeping = (): { spawn: Spawn; child: () => Child } => {
    let kept: Child | undefined;
    return {
      spawn: (spec) => (kept = spawnChild(spec)),
      child: () => {
        if (!kept) throw new Error('nothing was started');
        return kept;
      },
    };
  };
  const until = async (done: () => Promise<boolean>, ms = 10_000): Promise<void> => {
    for (const end = performance.now() + ms; !(await done()) && performance.now() < end; )
      await new Promise((resolve) => setTimeout(resolve, 25));
  };
  /** Whether a process runs. One that ended and was not reaped yet does not, though signal 0 reaches it. */
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return process.platform !== 'linux' || !/\) [ZX] /.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'));
    } catch {
      return false;
    }
  };
  /** Starts a process of its own group that ignores SIGTERM and holds no output, then stays or ends. */
  const STUBBORN =
    "const {spawn} = require('child_process');" +
    "const g = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('up')\"], {stdio: ['ignore', 'ignore', 'ignore', 'ipc']});" +
    "g.on('message', () => { console.log('grandchild ' + g.pid); g.disconnect(); g.unref(); });";
  const grandchildOf = (output: string): number => Number(/grandchild (\d+)/.exec(output)?.[1]);

  describe.skipIf(process.platform === 'win32')('and what it leaves running', () => {
    it('names a process of its group that outlived a stop, and signals nothing after the child ended', async () => {
      const controller = new AbortController();
      const { spawn, child } = keeping();
      let up: () => void = () => {};
      const ready = new Promise<void>((resolve) => (up = resolve));
      const run = runToExit(spawn, node(STUBBORN + 'setInterval(() => {}, 1000);'), {
        timeoutMs: 20_000,
        signal: controller.signal,
        graceMs: 60_000,
        closeInput: () => (up(), true),
      });
      await ready;
      controller.abort();
      const grandchild = grandchildOf((await run).output);
      try {
        expect(await child().leftovers?.()).toEqual({
          processes: [{ pid: grandchild, name: expect.stringMatching(/node/i) }],
        });
        expect(alive(grandchild)).toBe(true);
      } finally {
        if (grandchild) process.kill(grandchild, 'SIGKILL');
      }
      await until(async () => (await child().leftovers?.()) === undefined);
      expect(await child().leftovers?.()).toBeUndefined();
    }, 30_000);

    it('ends its whole group after a stop when asked, also what ignores SIGTERM and outlives the child', async () => {
      const controller = new AbortController();
      const { spawn, child } = keeping();
      let up: () => void = () => {};
      const ready = new Promise<void>((resolve) => (up = resolve));
      const run = runToExit(spawn, node(STUBBORN + 'setInterval(() => {}, 1000);'), {
        timeoutMs: 20_000,
        signal: controller.signal,
        graceMs: 400,
        endGroup: true,
        closeInput: () => (up(), true),
      });
      await ready;
      const stopped = Date.now();
      controller.abort();
      const result = await run;
      const grandchild = grandchildOf(result.output);
      try {
        expect(result.cancelled).toBe(true);
        expect(grandchild).toBeGreaterThan(0);
        // It had its grace before the SIGKILL.
        expect(Date.now() - stopped).toBeGreaterThanOrEqual(400);
        // macOS says nothing of a process that waits to be reaped: it is gone a moment later.
        await until(async () => !alive(grandchild), 5000);
        expect(alive(grandchild)).toBe(false);
        expect(await child().leftovers?.()).toBeUndefined();
      } finally {
        if (grandchild && alive(grandchild)) process.kill(grandchild, 'SIGKILL');
      }
    }, 30_000);

    it('leaves what a child that ended by itself started alone, even when asked to end the group', async () => {
      const { spawn, child } = keeping();
      const result = await runToExit(spawn, node(STUBBORN), { timeoutMs: 20_000, graceMs: 100, endGroup: true });
      const grandchild = grandchildOf(result.output);
      try {
        expect(result).toMatchObject({ code: 0, timedOut: false, cancelled: false });
        expect(alive(grandchild)).toBe(true);
        expect((await child().leftovers?.())?.processes.map(({ pid }) => pid)).toEqual([grandchild]);
      } finally {
        if (grandchild) process.kill(grandchild, 'SIGKILL');
      }
    }, 30_000);

    it('knows its own whatever a clock says, as in an LXC container that has an uptime of its own', async () => {
      // By these clocks everything there started long after the child ended.
      uptime.text = '1.00 1.00\n';
      vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
      const { spawn, child } = keeping();
      const result = await runToExit(spawn, node(STUBBORN), { timeoutMs: 20_000 });
      const grandchild = grandchildOf(result.output);
      try {
        expect((await child().leftovers?.())?.processes.map(({ pid }) => pid)).toEqual([grandchild]);
        child().kill('SIGKILL');
        await until(async () => !alive(grandchild));
        expect(alive(grandchild)).toBe(false);
      } finally {
        vi.useRealTimers();
        uptime.text = undefined;
        if (grandchild && alive(grandchild)) process.kill(grandchild, 'SIGKILL');
      }
    }, 30_000);

    it.runIf(process.platform === 'darwin')(
      'does not wait for a `ps` that hangs, and says that something runs',
      async () => {
        const limits: number[] = [];
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const limited = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (limits.push(ms), timeout(100)));
        ps.hangs = true;
        const { spawn, child } = keeping();
        const result = await runToExit(spawn, node(STUBBORN), { timeoutMs: 20_000 });
        const grandchild = grandchildOf(result.output);
        try {
          expect(await child().leftovers?.()).toEqual({ processes: [] });
          expect(Math.max(...limits)).toBeLessThanOrEqual(5000);
        } finally {
          ps.hangs = false;
          limited.mockRestore();
          if (grandchild) process.kill(grandchild, 'SIGKILL');
        }
      },
      30_000
    );

    it.each([
      ['stopped', 'setInterval(() => {}, 1000);'],
      ['ended by itself', 'setTimeout(() => process.exit(0), 100);'],
    ])(
      'does not wait for output something outside the group holds once the child %s, and says that it runs',
      async (how, then) => {
        // The process it starts leads a session of its own and inherits its output.
        const script =
          "const {spawn} = require('child_process');" +
          "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'inherit', detached: true});" +
          "g.unref(); console.log('grandchild ' + g.pid);" +
          then;
        const controller = new AbortController();
        const { spawn, child } = keeping();
        let up: () => void = () => {};
        const ready = new Promise<void>((resolve) => (up = resolve));
        const run = runToExit(spawn, node(script), {
          timeoutMs: 20_000,
          signal: controller.signal,
          graceMs: 200,
          closeMs: 200,
          closeInput: () => (up(), true),
        });
        await ready;
        if (how === 'stopped') controller.abort();
        const result = await run;
        const daemon = grandchildOf(result.output);
        try {
          expect(result).toMatchObject({ cancelled: how === 'stopped', timedOut: false });
          // It left the group, so it has no name here.
          expect(await child().leftovers?.()).toEqual({ processes: [] });
          expect(alive(daemon)).toBe(true);
        } finally {
          if (daemon) process.kill(daemon, 'SIGKILL');
        }
        await until(async () => (await child().leftovers?.()) === undefined);
        expect(await child().leftovers?.()).toBeUndefined();
      },
      30_000
    );

    it('reports nothing left once a stopped child and its own are gone', async () => {
      const controller = new AbortController();
      const { spawn, child } = keeping();
      const run = runToExit(spawn, node('setInterval(() => {}, 1000)'), {
        timeoutMs: 20_000,
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      controller.abort();
      expect((await run).cancelled).toBe(true);
      expect(await child().leftovers?.()).toBeUndefined();
    });

    describe('once its ID may be another’s', () => {
      let scratch = '';
      beforeEach(async () => {
        scratch = await mkdtemp(path.join(os.tmpdir(), 'studio-group-'));
      });
      afterEach(async () => {
        await rm(scratch, { recursive: true, force: true });
      });
      const file = (name: string): string => path.join(scratch, name);
      const there = async (name: string): Promise<string> =>
        (await readFile(file(name), 'utf8').catch(() => '')).trim();
      /**
       * A child that starts `first` in its group and ends. `first` starts `second` there when it
       * finds the file `go`, after the child's end, and ends itself when it finds `leave`. With
       * `output` both hold the output of the child, and the run goes on until it is stopped.
       */
      const relay = async (output = false) => {
        const wait = (name: string) => `\nwhile not os.path.exists(${JSON.stringify(file(name))}): time.sleep(0.02)\n`;
        const say = (name: string, value: string) =>
          `open(${JSON.stringify(file(`${name}.part`))}, 'w').write(str(${value})); os.rename(${JSON.stringify(file(`${name}.part`))}, ${JSON.stringify(file(name))})\n`;
        const streams = output ? 'stdin=-3' : 'stdin=-3, stdout=-3, stderr=-3';
        const first =
          'import os, subprocess, sys, time\n' +
          say('first', 'os.getpid()') +
          wait('go') +
          `second = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], ${streams})\n` +
          say('second', 'second.pid') +
          wait('leave');
        const script = `import subprocess, sys\nsubprocess.Popen([sys.executable, '-c', ${JSON.stringify(first)}], ${streams})\n`;
        const { spawn, child } = keeping();
        const spec = { command: 'python3', args: ['-c', script], env: { ...SYSTEM, PATH: process.env.PATH ?? '' } };
        const controller = new AbortController();
        const run = runToExit(spawn, spec, { timeoutMs: 60_000, graceMs: 200, signal: controller.signal });
        expect((await child().ownExit)?.code).toBe(0);
        await until(async () => (await there('first')) !== '');
        await writeFile(file('go'), '');
        await until(async () => (await there('second')) !== '');
        const [firstId, second] = [Number(await there('first')), Number(await there('second'))];
        return { child: child(), run, stop: () => controller.abort(), first: firstId, second };
      };

      it('neither names nor signals a group that nothing shows to be the child’s', async () => {
        const { child, first, second } = await relay();
        await writeFile(file('leave'), '');
        await until(async () => !alive(first));
        try {
          expect(alive(second)).toBe(true);
          expect(await child.leftovers?.()).toBeUndefined();
          child.kill('SIGKILL');
          await new Promise((resolve) => setTimeout(resolve, 500));
          expect(alive(second)).toBe(true);
        } finally {
          process.kill(second, 'SIGKILL');
        }
      }, 30_000);

      it('ends a stopped run although such a process holds its output, and leaves that one alone', async () => {
        const { run, stop, first, second } = await relay(true);
        await writeFile(file('leave'), '');
        await until(async () => !alive(first));
        try {
          const stopped = performance.now();
          stop();
          expect(await run).toMatchObject({ code: 0, cancelled: true });
          expect(performance.now() - stopped).toBeLessThan(10_000);
          expect(alive(second)).toBe(true);
        } finally {
          process.kill(second, 'SIGKILL');
        }
      }, 30_000);

      it('keeps to a process it saw there while the group was the child’s', async () => {
        const { child, first, second } = await relay();
        expect((await child.leftovers?.())?.processes.map(({ pid }) => pid).toSorted()).toEqual(
          [first, second].toSorted()
        );
        await writeFile(file('leave'), '');
        await until(async () => !alive(first));
        expect((await child.leftovers?.())?.processes.map(({ pid }) => pid)).toEqual([second]);
        child.kill('SIGKILL');
        await until(async () => !alive(second));
        expect(alive(second)).toBe(false);
      }, 30_000);
    });

    it('takes a process nobody reaped for ended, as a web host that is PID 1 of a container sees them', async () => {
      // A holder outside the group starts a process, puts it into the group and never waits for it.
      const holder =
        'import os, sys, time\nos.setpgid(0, 0)\nif os.fork() == 0:\n    os.setpgid(0, int(sys.argv[1]))\n    os._exit(0)\ntime.sleep(60)\n';
      const script =
        'import os, subprocess, sys, time\n' +
        `held = subprocess.Popen([sys.executable, '-c', ${JSON.stringify(holder)}, str(os.getpgid(0))], stdin=-3, stdout=-3, stderr=-3)\n` +
        "time.sleep(1)\nprint('grandchild', held.pid, flush=True)\n";
      const { spawn, child } = keeping();
      const result = await runToExit(
        spawn,
        { command: 'python3', args: ['-c', script], env: { ...SYSTEM, PATH: process.env.PATH ?? '' } },
        { timeoutMs: 20_000 }
      );
      const parent = grandchildOf(result.output);
      try {
        expect(result.code).toBe(0);
        expect(alive(parent)).toBe(true);
        expect(await child().leftovers?.()).toBeUndefined();
      } finally {
        if (parent) process.kill(parent, 'SIGKILL');
      }
    }, 30_000);
  });

  it('passes arguments without a shell and returns output and exit code', async () => {
    const result = await runToExit(spawnChild, node('console.log(process.argv[1]); process.exit(4)', '$HOME; echo x'), {
      timeoutMs: 20_000,
    });
    expect(result).toMatchObject({ code: 4, output: '$HOME; echo x\n' });
  });

  it('gives the child only the environment it was handed', async () => {
    process.env.STUDIO_EXTENSION_HELPER_TEST = 'inherited';
    try {
      const spec = node('console.log([process.env.STUDIO_EXTENSION_HELPER_TEST, process.env.ONLY].join())');
      const result = await runToExit(spawnChild, { ...spec, env: { ...SYSTEM, ONLY: 'given' } }, { timeoutMs: 20_000 });
      expect(result.output).toBe(',given\n');
    } finally {
      delete process.env.STUDIO_EXTENSION_HELPER_TEST;
    }
  });

  it('feeds input and lets the child end when its input closes', async () => {
    const result = await runToExit(
      spawnChild,
      node('process.stdin.on("data", (chunk) => process.stdout.write(String(chunk).toUpperCase()))'),
      { timeoutMs: 20_000, input: 'ping\n', closeInput: (line) => line === 'PING' }
    );
    expect(result).toMatchObject({ code: 0, output: 'PING\n' });
  });

  it('stops a process that would run forever', async () => {
    const result = await runToExit(spawnChild, node('setInterval(() => {}, 1000)'), { timeoutMs: 300, graceMs: 300 });
    expect(result).toMatchObject({ timedOut: true, cancelled: false });
    expect(result.code).not.toBe(0);
  });

  it('reports a missing executable instead of throwing', async () => {
    const result = await runToExit(
      spawnChild,
      { command: path.join(os.tmpdir(), 'studio-extension-helper-absent', 'python'), args: [], env: {} },
      { timeoutMs: 20_000 }
    );
    expect(result).toMatchObject({ failedToStart: true });
  });
});
