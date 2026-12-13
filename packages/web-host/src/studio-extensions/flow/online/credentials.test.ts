import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scriptedSpawn } from '../../../../tests/fixtures/extensionRuntime';
import { runToExit, spawnChild } from '../../process';
import { ExtensionFailure } from '../../types';
import { managementEnvironment } from '../environment';
import {
  credentialSecrets,
  parseCredentialEntries,
  privateGitAccess,
  privateGitEnvironment,
  quietHelper,
  refuseInlineSecrets,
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
      secrets: credentialSecrets([['credential.helper', 'osxkeychain']]),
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
const SECRET = 's3cr3t+Studio/Test:Value"q';

/**
 * The forms a tool may print a value in, each with the part of it that must not survive the
 * mask: what no installer output may hold.
 */
function printedForms(secret: string): { printed: string; hidden: string }[] {
  const same = (form: string) => ({ printed: form, hidden: form });
  // Inside an Authorization header, after a user name: what encodes the secret's bytes alone.
  const header = Buffer.from(`someone:${secret}`).toString('base64');
  return [
    same(secret),
    same(JSON.stringify(secret).slice(1, -1)),
    same(encodeURIComponent(secret)),
    same(secret.replace(/[^\w]/g, '\\$&')),
    { printed: Buffer.from(secret).toString('base64'), hidden: Buffer.from(secret).toString('base64').slice(0, 16) },
    { printed: `Authorization: Basic ${header}`, hidden: header.slice(12, 28) },
  ];
}

describe('what private Git refuses', () => {
  const refused = (value: string, name = 'credential.helper'): string | undefined => {
    try {
      refuseInlineSecrets([[name, value]]);
      return undefined;
    } catch (error) {
      return error instanceof ExtensionFailure ? error.code : 'other';
    }
  };

  it.each([
    'osxkeychain',
    'store --file /Users/someone/.git-credentials',
    'cache --timeout=900',
    '!gh auth git-credential',
    '!pass show git/token',
    '/opt/gcm/git-credential-manager',
    '!f() { echo "password=$(cat ~/.token)"; }; f',
    '/opt/helper --token=$TOKEN',
    '',
  ])('keeps the helper %j: it carries no secret of its own', (value) => {
    expect(refused(value)).toBeUndefined();
  });

  it.each([
    '!f() { echo username=someone; echo password=hunter22; }; f',
    '!echo "token=ghp_abcdefgh"',
    '/opt/helper --token abcdefgh',
    "/opt/helper --password='hunter22'",
    '!helper --url https://someone:hunter22@git.example.com',
    // A here-document would swallow the end of the wrapper that discards the helper's messages.
    '!cat <<END',
  ])('refuses the helper %j before anything runs, naming no value', (value) => {
    expect(refused(value)).toBe('PRIVATE_GIT_INLINE_SECRET');
    try {
      refuseInlineSecrets([['credential.helper', value]]);
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('hunter22');
      expect((error as ExtensionFailure).detail.join(' ')).not.toContain('hunter22');
    }
  });

  it('refuses a password in the address of an entry', () => {
    expect(refused('osxkeychain', 'credential.https://someone:hunter22@git.example.com.helper')).toBe(
      'PRIVATE_GIT_INLINE_SECRET'
    );
    expect(refused('someone', 'credential.https://git.example.com.username')).toBeUndefined();
  });

  it('refuses while reading the configuration, before an installer gets it', async () => {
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
  it('derives the printed forms of every piece of a value, and leaves Git words and syntax alone', () => {
    const secrets = credentialSecrets([
      ['credential.helper', `!/opt/helper --account '${SECRET}'`],
      ['credential.usehttppath', 'true'],
    ]);
    const mask = (text: string) =>
      [...secrets].toSorted((a, b) => b.length - a.length).reduce((out, secret) => out.replaceAll(secret, '***'), text);
    for (const { printed, hidden } of printedForms(SECRET.slice(0, -2)))
      expect(mask(`said ${printed} here`)).not.toContain(hidden);
    expect(secrets).not.toContain('true');
    expect(secrets.every((secret) => secret.length >= 4 && !/\s/.test(secret))).toBe(true);
  });

  it('records the masks with the entries it read', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print(`credential.helper\n/opt/helper --account ${SECRET}\0`);
      child.exit(0);
    });
    const access = await privateGitAccess({ spawn, user: { HOME: '/Users/someone' } }, '/tmp/work', 1000);
    expect(access.secrets).toContain(SECRET.slice(0, -2));
  });
});

// A real Git running a real helper; helpers are not offered on Windows.
describe.skipIf(process.platform === 'win32')('a credential helper under an installer', () => {
  let root = '';
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-quiet-helper-')));
    await Promise.all(['home', 'work', 'agent'].map((name) => mkdir(path.join(root, name))));
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  /** The installer environment of 1b with these entries, and the run as the installer's Git does it. */
  const fill = async (entries: [string, string][]) => {
    const env = managementEnvironment({ PATH: '/usr/bin:/bin' }, process.platform, {
      agentDirectory: path.join(root, 'agent'),
      nativeSite: '/bundle/native-site',
      constraintsUrl: 'file:///constraints.txt',
      online: {
        indexUrl: 'https://index.invalid/simple/',
        home: path.join(root, 'home'),
        work: path.join(root, 'work'),
        access: { privateGit: { credentials: entries } },
      },
    });
    refuseInlineSecrets(entries);
    return runToExit(
      spawnChild,
      { command: 'git', args: ['credential', 'fill'], env, cwd: path.join(root, 'work') },
      {
        timeoutMs: 20_000,
        redact: true,
        secrets: credentialSecrets(entries),
        input: 'protocol=https\nhost=git.example.com\n\n',
      }
    );
  };

  it('keeps what the helper prints about itself out of the output, in any quoting', async () => {
    const helper = path.join(root, 'noisy-helper');
    const marker = path.join(root, 'helper-ran');
    // The helper echoes its own argument (the stand-in secret) in several forms, as a failing
    // helper's diagnostics might, and gives Git nothing.
    await writeFile(
      helper,
      [
        '#!/bin/sh',
        `: > '${marker}'`,
        'secret="$2"',
        'printf "error: account \'%s\' failed\\n" "$secret" >&2',
        'printf "error: account \\"%s\\"\\n" "$secret" >&2',
        'printf \'{"account": "%s"}\\n\' "$secret" >&2',
        'printf "account=%s\\n" "$secret" >&2',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const value = SECRET.slice(0, -2);
    const result = await fill([['credential.helper', `${helper} --account ${value}`]]);
    await expect(realpath(marker)).resolves.toBe(marker);
    // Git's own message still shows; the helper's do not.
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/could not read Username|terminal prompts disabled/);
    for (const { hidden } of printedForms(value)) expect(result.output).not.toContain(hidden);
    expect(result.output).not.toContain('failed');
  });

  it('masks a value Git itself quotes in its own message', async () => {
    const value = SECRET.slice(0, -2);
    const result = await fill([['credential.usehttppath', value]]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("bad boolean config value '***'");
    expect(result.output).not.toContain(value);
  });

  it('still gives Git what the helper answers', async () => {
    const helper = path.join(root, 'answering-helper');
    await writeFile(
      helper,
      '#!/bin/sh\necho "warning: from the helper" >&2\necho username=someone\necho password=stand-in\n',
      {
        mode: 0o755,
      }
    );
    const result = await fill([['credential.helper', helper]]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('username=someone');
    expect(result.output).not.toContain('from the helper');
  });

  it('wraps each kind of helper as Git would run it', () => {
    expect(quietHelper('')).toBe('');
    expect(quietHelper('osxkeychain')).toContain('\ngit credential-osxkeychain "$@"\n} 2>/dev/null;');
    expect(quietHelper('/opt/helper --flag')).toContain('\n/opt/helper --flag "$@"\n');
    expect(quietHelper('!gh auth git-credential')).toContain('\ngh auth git-credential "$@"\n');
  });
});
