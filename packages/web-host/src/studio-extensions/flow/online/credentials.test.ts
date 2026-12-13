import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scriptedSpawn } from '../../../../tests/fixtures/extensionRuntime';
import { masker, runToExit, spawnChild } from '../../process';
import { ExtensionFailure } from '../../types';
import { managementEnvironment, privateGitVariables } from '../environment';
import {
  credentialSecrets,
  parseCredentialEntries,
  passedCredentials,
  privateGitAccess,
  privateGitEnvironment,
  quietHelper,
  refuseInlineSecrets,
  WITHHELD_OUTPUT,
  writeGitShim,
} from './credentials';

const run = promisify(execFile);

const USER: NodeJS.ProcessEnv = {
  HOME: '/Users/someone',
  XDG_CONFIG_HOME: '/Users/someone/.config',
  SSH_AUTH_SOCK: '/private/tmp/agent.sock',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/501/bus',
  SSH_AGENT_PID: '42',
  GIT_SSH_COMMAND: 'ssh -i /elsewhere/key',
  GIT_CONFIG_GLOBAL: '/elsewhere/gitconfig',
  HTTPS_PROXY: 'http://ambient.invalid:3128',
  ANTHROPIC_API_KEY: 'secret',
};

describe('what private Git takes from the user environment', () => {
  it('keeps the agent, the home for reading Git configuration, and nothing else', () => {
    expect(privateGitEnvironment(USER, 'darwin')).toEqual({
      HOME: '/Users/someone',
      XDG_CONFIG_HOME: '/Users/someone/.config',
      SSH_AUTH_SOCK: '/private/tmp/agent.sock',
    });
  });

  it('also keeps the session bus on Linux, where secret-service helpers need it', () => {
    expect(privateGitEnvironment(USER, 'linux')).toMatchObject({
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/501/bus',
    });
  });

  it('keeps nothing on Windows, where git installs are not offered', () => {
    expect(privateGitEnvironment(USER, 'win32')).toEqual({});
  });

  it('skips empty values', () => {
    expect(privateGitEnvironment({ HOME: '', SSH_AUTH_SOCK: '' }, 'darwin')).toEqual({});
  });
});

describe('the credential entries Git reports', () => {
  it('keeps credential entries in order, reads a name without a value as true, and drops anything else', () => {
    const output =
      'credential.helper\nosxkeychain\0' +
      'credential.helper\n\0' +
      'credential.https://git.example.com.helper\n/usr/local/bin/git-credential-manager\0' +
      'credential.usehttppath\0' +
      'alias.st\nstatus\0' +
      'core.sshcommand\nssh -i /elsewhere/key\0';
    expect(parseCredentialEntries(output)).toEqual([
      ['credential.helper', 'osxkeychain'],
      ['credential.helper', ''],
      ['credential.https://git.example.com.helper', '/usr/local/bin/git-credential-manager'],
      ['credential.usehttppath', 'true'],
    ]);
  });

  it('keeps at most 64 entries', () => {
    expect(parseCredentialEntries('credential.helper\nx\0'.repeat(80))).toHaveLength(64);
  });
});

describe('reading the user credential configuration', () => {
  it('asks Git for credential entries only, with the user home, from a directory where no repository is found', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('credential.helper\nosxkeychain\0');
      child.exit(0);
    });
    const access = await privateGitAccess(
      { spawn, user: privateGitEnvironment(USER, 'darwin') },
      '/data/generations/g1/install-home',
      5000
    );
    expect(access).toEqual({
      sshAuthSock: '/private/tmp/agent.sock',
      credentials: [['credential.helper', 'osxkeychain']],
      secrets: credentialSecrets([['credential.helper', 'osxkeychain']]).secrets,
    });
    expect(spawn.calls).toEqual([
      {
        command: 'git',
        args: ['config', '--null', '--get-regexp', '^credential\\.'],
        cwd: '/data/generations/g1/install-home',
        env: {
          PATH: '/usr/bin:/bin',
          HOME: '/Users/someone',
          XDG_CONFIG_HOME: '/Users/someone/.config',
          LC_ALL: 'C',
          GIT_CEILING_DIRECTORIES: '/data/generations/g1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    ]);
  });

  it.each([
    ['no entry (exit 1)', 1],
    ['a configuration Git cannot read (exit 128)', 128],
  ])('uses no helper for %s', async (_case, code) => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('credential.helper\nhalf');
      child.exit(code);
    });
    expect(
      (await privateGitAccess({ spawn, user: { HOME: '/home/someone' } }, '/data/x/home', 5000)).credentials
    ).toEqual([]);
  });

  it('starts nothing without a home to read from', async () => {
    const spawn = scriptedSpawn((_spec, child) => child.exit(0));
    expect(await privateGitAccess({ spawn, user: { SSH_AUTH_SOCK: '/tmp/a' } }, '/data/x/home', 5000)).toEqual({
      sshAuthSock: '/tmp/a',
      credentials: [],
    });
    expect(spawn.calls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('reading the credential configuration with the real Git', () => {
  let scratch = '';
  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-credentials-')));
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it('returns the global credential entries and includes, but no other setting and nothing of a repository', async () => {
    const home = path.join(scratch, 'home');
    await mkdir(home);
    await writeFile(path.join(home, 'included'), '[credential "https://git.example.com"]\n\tusername = someone\n');
    await writeFile(
      path.join(home, '.gitconfig'),
      `[include]\n\tpath = ${path.join(home, 'included')}\n[credential]\n\thelper = /opt/example/git-credential-example\n[alias]\n\tst = status\n[core]\n\tsshCommand = ssh -i /elsewhere/key\n`
    );
    // The candidate directory sits inside a repository whose own configuration names a helper.
    const repository = path.join(scratch, 'repository');
    await mkdir(repository);
    await run('git', ['init', '--quiet', repository], { env: { PATH: '/usr/bin:/bin', HOME: home } });
    await run('git', ['config', 'credential.helper', 'repository-helper'], {
      cwd: repository,
      env: { PATH: '/usr/bin:/bin', HOME: home },
    });
    const cwd = path.join(repository, 'generations', 'g1', 'install-home');
    await mkdir(cwd, { recursive: true });
    const { credentials } = await privateGitAccess({ spawn: spawnChild, user: { HOME: home } }, cwd, 10_000);
    expect(credentials).toEqual(
      expect.arrayContaining([
        ['credential.helper', '/opt/example/git-credential-example'],
        ['credential.https://git.example.com.username', 'someone'],
      ])
    );
    expect(credentials.every(([name]) => name.startsWith('credential.'))).toBe(true);
    expect(credentials.map(([, value]) => value)).not.toContain('repository-helper');
  });
});

/** A stand-in secret with characters that change under JSON, percent and shell escaping. */
const SECRET = 's3cr3t+Studio/Tëst:Value';

/**
 * The forms a tool may print a value in, each with the part of it that must not survive the
 * mask: what no installer output may hold.
 */
function printedForms(secret: string): { printed: string; hidden: string }[] {
  const same = (form: string) => ({ printed: form, hidden: form });
  // Inside an Authorization header, after a user name: what encodes the secret's bytes alone.
  const header = Buffer.from(`someone:${secret}`).toString('base64');
  const plain = Buffer.from(secret).toString('base64');
  return [
    same(secret),
    same(JSON.stringify(secret).slice(1, -1)),
    // Python's json.dumps writes non-ASCII as \uXXXX.
    same(secret.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)),
    same(encodeURIComponent(secret)),
    same(secret.replace(/[^\w]/g, '\\$&')),
    { printed: plain, hidden: plain.slice(0, 16) },
    { printed: `Authorization: Basic ${header}`, hidden: header.slice(12, 28) },
  ];
}

const refusal = (value: string, name = 'credential.helper'): string | undefined => {
  try {
    refuseInlineSecrets([[name, value]]);
    return undefined;
  } catch (error) {
    return error instanceof ExtensionFailure ? error.code : 'other';
  }
};

describe('what private Git refuses and passes on', () => {
  it.each([
    'osxkeychain',
    'store --file /Users/someone/.git-credentials',
    'cache --timeout=900',
    '!gh auth git-credential',
    '!pass show git/token',
    '/opt/gcm/git-credential-manager',
    '!f() { echo "password=$(cat ~/.token)"; }; f',
    '/opt/helper --token=$TOKEN',
    // A quoted `<<` is an argument, and a here-document runs as written (the wrapper passes the command as text).
    "!/opt/helper --label 'a<<b'",
    '!cat <<END',
    '',
  ])('keeps the helper %j: it carries no secret of its own', (value) => {
    expect(refusal(value)).toBeUndefined();
  });

  it.each([
    '!f() { echo username=someone; echo password=hunter22; }; f',
    '!echo "token=ghp_abcdefgh"',
    '/opt/helper --token abcdefgh',
    "/opt/helper --password='hunter22'",
    '!helper --url https://someone:hunter22@git.example.com',
  ])('refuses the helper %j before anything runs, naming no value', (value) => {
    expect(refusal(value)).toBe('PRIVATE_GIT_INLINE_SECRET');
    try {
      refuseInlineSecrets([['credential.helper', value]]);
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('hunter22');
      expect((error as ExtensionFailure).detail.join(' ')).not.toContain('hunter22');
    }
  });

  it('refuses a password in the address of an entry', () => {
    expect(refusal('osxkeychain', 'credential.https://someone:hunter22@git.example.com.helper')).toBe(
      'PRIVATE_GIT_INLINE_SECRET'
    );
    expect(refusal('someone', 'credential.https://git.example.com.username')).toBeUndefined();
  });

  it('passes on only the settings Git and Git Credential Manager read', () => {
    expect(
      passedCredentials([
        ['credential.helper', 'osxkeychain'],
        ['credential.https://git.example.com.token', 'ghp_literal'],
        ['credential.https://git.example.com.username', 'someone'],
        ['credential.usehttppath', 'true'],
        ['credential.httpproxy', 'http://someone:secret@proxy.invalid'],
        ['credential.tracesecrets', 'true'],
        ['credential.credentialstore', 'secretservice'],
      ])
    ).toEqual([
      ['credential.helper', 'osxkeychain'],
      ['credential.https://git.example.com.username', 'someone'],
      ['credential.usehttppath', 'true'],
      ['credential.credentialstore', 'secretservice'],
    ]);
  });

  it('refuses while reading the configuration, before any helper or installer runs', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('credential.helper\n!f() { echo password=hunter22; }; f\0');
      child.exit(0);
    });
    await expect(
      privateGitAccess({ spawn, user: { HOME: '/Users/someone' } }, '/tmp/work', 1000)
    ).rejects.toMatchObject({ code: 'PRIVATE_GIT_INLINE_SECRET' });
  });
});

describe('what private Git masks', () => {
  const masked = (entries: [string, string][], text: string): string => {
    const { secrets } = credentialSecrets(entries);
    return masker(secrets)(text);
  };

  it('derives the printed forms of every piece of a value', () => {
    const entries: [string, string][] = [['credential.helper', `!/opt/helper --account '${SECRET}'`]];
    for (const { printed, hidden } of printedForms(SECRET))
      expect(masked(entries, `said ${printed} here`)).not.toContain(hidden);
  });

  it('masks a literal default of a variable expansion, a positional argument and a four-character piece', () => {
    const entries: [string, string][] = [['credential.helper', '!/opt/helper ${TOKEN:-dflt9secret} posArg7']];
    const text = masked(entries, `got dflt9secret and posArg7 and ${Buffer.from('dflt').toString('base64')}`);
    expect(text).not.toContain('dflt9secret');
    expect(text).not.toContain('posArg7');
  });

  it('masks a user name whole, and withholds the output when it is too short to mask', () => {
    expect(credentialSecrets([['credential.https://git.example.com.username', 'someone']])).toMatchObject({
      withhold: false,
    });
    expect(masked([['credential.username', 'someone']], 'user someone failed')).toBe('user *** failed');
    expect(credentialSecrets([['credential.username', 'bob']]).withhold).toBe(true);
    // Booleans and numbers are what their settings hold: no secret, nothing masked.
    expect(credentialSecrets([['credential.usehttppath', 'true']]).secrets).toEqual([]);
  });

  it('withholds instead of masking when the values give more masks than it keeps', () => {
    const many = Array.from({ length: 64 }, (_, index): [string, string] => [
      'credential.helper',
      `/opt/helper ${Array.from({ length: 12 }, (_, word) => `word${index}x${word}`).join(' ')}`,
    ]);
    expect(credentialSecrets(many)).toEqual({ secrets: [], withhold: true });
  });

  it('records the masks and the withholding with the entries it read', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print(`credential.helper\n/opt/helper --account ${SECRET}\0credential.username\nbob\0`);
      child.exit(0);
    });
    const access = await privateGitAccess({ spawn, user: { HOME: '/Users/someone' } }, '/tmp/work', 1000);
    expect(access.secrets).toContain(SECRET);
    expect(access.withhold).toBe(true);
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

  it('withholds the output of a run when asked to, and still reads the answer', async () => {
    const result = await runToExit(
      spawnChild,
      { command: process.execPath, args: ['-e', 'console.log("answer bob")'], env: { PATH: process.env.PATH ?? '' } },
      { timeoutMs: 20_000, redact: true, secrets: ['bob'], withheld: WITHHELD_OUTPUT }
    );
    expect(result.output).toBe(WITHHELD_OUTPUT);
    expect(result.stdout).toContain('answer bob');
  });
});

// A real Git running real helpers; helpers are not offered on Windows.
describe.skipIf(process.platform === 'win32')('a credential helper under Studio', () => {
  let root = '';
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-quiet-helper-')));
    await Promise.all(['home', 'work', 'agent'].map((name) => mkdir(path.join(root, name))));
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  const online = (access: Parameters<typeof managementEnvironment>[2]['online']) =>
    managementEnvironment({ PATH: '/usr/bin:/bin' }, process.platform, {
      agentDirectory: path.join(root, 'agent'),
      nativeSite: '/bundle/native-site',
      constraintsUrl: 'file:///constraints.txt',
      online: access,
    });
  const access = (entries: [string, string][], extra = {}) => ({
    indexUrl: 'https://index.invalid/simple/',
    home: path.join(root, 'home'),
    work: path.join(root, 'work'),
    access: { privateGit: { credentials: entries, sshAuthSock: path.join(root, 'agent.sock') }, ...extra },
  });

  /** `git credential fill` with private Git, as Studio's own Git runs it. */
  const fill = async (entries: [string, string][]) => {
    refuseInlineSecrets(entries);
    return runToExit(
      spawnChild,
      {
        command: 'git',
        args: ['credential', 'fill'],
        // A helper named without a path is found as `git-credential-<name>` on the PATH.
        env: { ...online(access(entries)), PATH: `${path.join(root, 'bin')}:/usr/bin:/bin` },
        cwd: path.join(root, 'work'),
      },
      {
        timeoutMs: 20_000,
        redact: true,
        secrets: credentialSecrets(entries).secrets,
        input: 'protocol=https\nhost=git.example.com\n\n',
      }
    );
  };
  const helper = async (name: string, body: string): Promise<string> => {
    const file = path.join(root, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };

  it('keeps what the helper prints about itself out of the output, in any quoting', async () => {
    // The helper echoes its own argument (the stand-in secret) in several forms, as a failing
    // helper's diagnostics might, and gives Git nothing.
    const noisy = await helper(
      'noisy-helper',
      [
        'secret="$2"',
        `printf "error: account '%s' failed\\n" "$secret" >&2`,
        `printf 'error: account "%s"\\n' "$secret" >&2`,
        `printf '{"account": "%s"}\\n' "$secret" >&2`,
        `printf "account=%s\\n" "$secret" >&2`,
        'exit 1',
      ].join('\n')
    );
    const result = await fill([['credential.helper', `${noisy} --account ${SECRET}`]]);
    expect(result.code).not.toBe(0);
    // Git's own message and Studio's fixed line show; the helper's do not.
    expect(result.output).toMatch(/could not read Username|terminal prompts disabled/);
    expect(result.output).toMatch(/aelix-studio: the Git credential .*failed with exit status 1/);
    for (const { hidden } of printedForms(SECRET)) expect(result.output).not.toContain(hidden);
    expect(result.output).not.toContain('failed\n');
  });

  it('keeps a value the helper read from its store out of Git\'s "invalid credential line" warning', async () => {
    // A store value printed without `key=` on stdout: Git would quote the whole line.
    const store = await helper(
      'store-helper',
      'echo "ghp_FromTheStore0123"\necho username=someone\necho password=stand-in'
    );
    const result = await fill([['credential.helper', store]]);
    expect(result.output).not.toContain('ghp_FromTheStore0123');
    expect(result.stdout).toContain('username=someone');
  });

  it('masks a value Git itself quotes in its own message', async () => {
    const result = await fill([['credential.usehttppath', SECRET]]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("bad boolean config value '***'");
    expect(result.output).not.toContain(SECRET);
  });

  it('runs each helper form with the arguments Git gives it, spaces and non-ASCII included', async () => {
    const log = path.join(root, 'arguments.log');
    const recorder = await helper(
      'recording-helper',
      `printf '%s|' "$@" >> '${log}'\necho >> '${log}'\necho username=someone\necho password=stand-in`
    );
    const bin = path.join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'git-credential-recording'), `#!/bin/sh\nexec '${recorder}' "$@"\n`, {
      mode: 0o755,
    });
    const forms: [string, string][] = [
      ['absolute path with an argument', `${recorder} 'ä b'`],
      ['shell snippet that passes "$@"', `!'${recorder}' "$@"`],
      ['helper name', 'recording'],
    ];
    for (const [, value] of forms) {
      // oxlint-disable-next-line no-await-in-loop -- one Git run at a time, one log
      const result = await fill([['credential.helper', value]]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('password=stand-in');
    }
    // As Git runs them: the argument as written, then the operation, once.
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['ä b|get|', 'get|', 'get|']);
  });

  it('says plainly when the helper cannot be started', async () => {
    const result = await fill([['credential.helper', path.join(root, 'missing-helper')]]);
    expect(result.output).toMatch(/aelix-studio: the Git credential .*could not be started/);
  });

  it('gives private Git to the Git that pip runs, and nothing of it to anything else', async () => {
    const entries: [string, string][] = [['credential.helper', `/opt/helper --account ${SECRET}`]];
    const full = online(access(entries));
    const plain = online({ ...access(entries), access: {} });
    const shim = await writeGitShim(path.join(root, 'home', 'studio-git'), privateGitVariables(full, plain));
    const installer = online({ ...access(entries), access: { gitShim: shim } });
    // Not in the installer's environment: what pip, native and a build see.
    expect(JSON.stringify(installer)).not.toContain(SECRET);
    expect(installer).not.toHaveProperty('SSH_AUTH_SOCK');
    expect(installer.PATH.split(':')[0]).toBe(shim);
    // The Git found on that PATH gets them, as Studio's own Git does.
    const seen = await runToExit(
      spawnChild,
      {
        command: 'git',
        args: ['config', '--get-all', 'credential.helper'],
        env: installer,
        cwd: path.join(root, 'work'),
      },
      { timeoutMs: 20_000 }
    );
    expect(seen.stdout).toContain(SECRET);
    const agent = await runToExit(
      spawnChild,
      { command: 'sh', args: ['-c', 'echo "agent=$SSH_AUTH_SOCK"'], env: installer, cwd: path.join(root, 'work') },
      { timeoutMs: 20_000 }
    );
    expect(agent.stdout.trim()).toBe('agent=');
    const shimmed = await readFile(path.join(shim, 'git-environment.sh'), 'utf8');
    expect(shimmed).toContain('SSH_AUTH_SOCK=');
    expect((await stat(path.join(shim, 'git-environment.sh'))).mode & 0o077).toBe(0);
  });

  it('wraps an empty helper (the reset) as itself', () => {
    expect(quietHelper('')).toBe('');
  });
});
