import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { scriptedSpawn } from '../../../../tests/fixtures/extensionRuntime';
import { runToExit, spawnChild } from '../../process';
import { ExtensionFailure } from '../../types';
import { managementEnvironment } from '../environment';
import {
  decidePrivateGitDependencies,
  dependencyNeedingGitAccess,
  gitCredentialEntries,
  HELPER_TIMEOUT_MS,
  parseCredentialEntries,
  privateGitAccess,
  privateGitEnvironment,
  publicGitCheck,
  runPrivateGit,
  scanGitDependencies,
  type GitDependencyScan,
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
      helperHome: { HOME: '/Users/someone', XDG_CONFIG_HOME: '/Users/someone/.config' },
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

const refusal = (value: string, name = 'credential.helper'): string | undefined => {
  try {
    gitCredentialEntries([[name, value]]);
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
    '!helper "${KEYCHAIN_PATH:-/opt/keychain}" "${TOKEN_FILE:-/run/credentials}"',
    // A quoted `<<` is an argument, and a here-document runs as written (the wrapper passes the command as text).
    "!/opt/helper --label 'a<<b'",
    "!cat <<'END'\nlabel=example\nEND\n:",
    '',
  ])('keeps the helper %j: it carries no secret of its own', (value) => {
    expect(refusal(value)).toBeUndefined();
  });

  it.each([
    '!f() { echo username=someone; echo password=hunter22; }; f',
    '!echo "token=ghp_abcdefgh"',
    "!cat <<'END'\ncredential=fixture\nEND\n:",
    '!cat <<-END\n\toauth_refresh_token=fixture\nEND\n:',
    '!helper --token=${TOKEN:-fixture}',
    '!helper ${TOKEN:-fixture}',
    '/opt/helper --token abcdefgh',
    '/opt/helper --verbose --token fixture',
    '/opt/helper --token="  fixture"',
    "!echo 'password=$literal'",
    "!echo 'password=  fixture'",
    "!cat <<'END'\ncredential=  fixture\nEND\n:",
    "!cat <<'END'\npassword=$literal\nEND\n:",
    "/opt/helper --password='hunter22'",
    '!helper --url https://someone:hunter22@git.example.com',
  ])('refuses the helper %j before anything runs, naming no value', (value) => {
    expect(refusal(value)).toBe('PRIVATE_GIT_INLINE_SECRET');
    try {
      gitCredentialEntries([['credential.helper', value]]);
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('hunter22');
      expect((error as ExtensionFailure).detail.join(' ')).not.toContain('hunter22');
    }
  });

  // The delta review's table (Studio #173): a helper that only looks a credential up passes,
  // a credential written into the setting is refused. A printf placeholder is not a value.
  it.each([
    ['printf, single-quoted format, value from a command', `!f() { printf 'password=%s\\n' "$(pass show git)"; }; f`],
    [
      'printf, double-quoted format, value from the environment',
      `!f() { printf "password=%s\\n" "$GITHUB_TOKEN"; }; f`,
    ],
    ['printf, a real newline in the format', `!f() { printf "username=%s\npassword=%s\n" "$U" "$P"; }; f`],
    ['printf with --', `!f() { printf -- 'password=%s\\n' "$TOK"; }; f`],
    ['printf with a format from a variable', `!f() { fmt='password=%s\\n'; printf "$fmt" "$(pass git)"; }; f`],
    ['echo of a variable', `!f() { echo "password=\${GITHUB_TOKEN}"; }; f`],
    ['GitHub Actions style', `!f() { sleep 1; echo "username=x-access-token"; echo "password=\${GH_TOKEN}"; }; f`],
    ['aws codecommit', '!aws codecommit credential-helper $@'],
    ['git-credential-oauth', 'oauth'],
    ['--token-file', '/opt/helper --token-file /run/token'],
    ['--token-env', '/opt/helper --token-env GITHUB_TOKEN'],
    ['--token-command', `/opt/helper --token-command 'pass show git'`],
    ['vault', `!f() { echo "password=$(vault kv get -field=token secret/git)"; }; f`],
    ['1Password', `!f() { echo "password=$(op read op://vault/git/token)"; }; f`],
    ['a here-document of variables', `!f() { cat <<EOF\nusername=$GIT_USER\npassword=$GIT_TOKEN\nEOF\n}; f`],
    ['a quoted here-document without credential fields', `!f() { cat <<'EOF'\nusername=bot\nEOF\n}; f`],
    [
      'a lookup on its own line next to a quoted here-document',
      `!f() {\nTOKEN=$(security find-generic-password -w -s git)\ncat <<'EOF'\nusername=bot\nEOF\necho "password=$TOKEN"; }; f`,
    ],
    [
      'a lookup on its own line',
      `!f() {\nTOKEN=$(security find-generic-password -w -s git)\necho "password=$TOKEN"; }; f`,
    ],
    ['--secret-store', '/opt/helper --secret-store keychain'],
    ['--password-stdin', '/opt/helper --password-stdin'],
    ['--no-token', '/opt/helper --no-token'],
    ['--access-key-id', '/opt/helper --access-key-id AKIA_FAKE'],
    ['--api-key-file', '/opt/helper --api-key-file /run/k'],
    ['--token=$TOKEN', '/opt/helper --token=$TOKEN'],
    ['--token "$TOKEN"', '/opt/helper --token "$TOKEN"'],
    ['--token ${TOKEN}', '/opt/helper --token ${TOKEN}'],
    ['--token $(cat …)', '/opt/helper --token $(cat /run/f)'],
    ['--token `cat …`', '/opt/helper --token `cat /run/f`'],
    // A secret computed in other ways is not found; private Git withholds all of its output.
    ['a value decoded at run time', `!f() { echo "password=$(echo aHVudGVyMg== | base64 -d)"; }; f`],
    ['a value assigned first', `!f() { P=hunter22; echo "password=$P"; }; f`],
    ['a value exported first', `!f() { export PASS=hunter22; echo "password=$PASS"; }; f`],
    ['a positional argument', '/opt/helper hunter22'],
    ['a short option', '/opt/helper -t hunter22'],
    ['a value a command substitution prints', `!f() { echo "password=$(echo hunter22)"; }; f`],
    // The second review: what a comment says is no setting, and a key option may name a file.
    ['an example in a comment', `!f() { echo "password=$TOKEN"; } # password=example\nf`],
    ['an address example in a comment', '!pass show git # https://someone:hunter22@git.example.com'],
    ['a key file', '/opt/helper --key /run/keys/git.pem'],
    ['a token file', '/opt/helper --pat=~/.config/helper/pat'],
    ['an auth value that is a lookup', '/opt/helper --auth "$GIT_AUTH"'],
    // The third review: an option that names what to look up, or how to sign in.
    ['LastPass', `!f() { echo "password=$(lpass show --password github.com)"; }; f`],
    ['LastPass before a pipe', '!lpass show --password github.com 2>/dev/null | sed s/^/password=/'],
    ['gopass in backquotes', '!echo password=`gopass show --password git/github`'],
    ['Google Secret Manager', '!echo "password=$(gcloud secrets versions access latest --secret=github-token)"'],
    ['Google Secret Manager, two words', '!echo "password=$(gcloud secrets versions access 1 --secret git)"'],
    ['an S3 object', '!echo "password=$(aws s3api get-object --bucket b --key github-token /dev/stdout)"'],
    ['a sign-in mode', '/opt/helper --auth oauth'],
    ['a sign-in mode after =', '/opt/helper --auth=browser'],
    ['the name of a key', '/opt/helper --key github'],
    ['a literal percent before the placeholder', `!f() { printf 'password=%%%s\\n' "$T"; }; f`],
  ])('keeps the review case %s', (_case, value) => {
    expect(refusal(value)).toBeUndefined();
  });

  it.each([
    ['credential.credentialStore', 'secretservice'],
    ['credential.gitHubAuthModes', 'browser'],
    ['credential.azreposCredentialType', 'oauth'],
    ['credential.traceSecrets', 'false'],
    ['credential.bitbucketAlwaysRefreshCredentials', 'true'],
    ['credential.cacheOptions', '--timeout 300'],
    ['credential.oauthRefreshToken', ''],
    ['credential.https://user@host.example.helper', 'osxkeychain'],
    ['credential.https://host.example.username', 'alice'],
  ])('keeps the review setting %s = %j', (name, value) => {
    expect(refusal(value, name)).toBeUndefined();
  });

  it.each([
    ['a single-quoted --token value, which is literal text', "/opt/helper --token '$TOKEN'"],
    ['a literal printf argument for a password field', `!f() { printf "password=%s\\n" hunter22; }; f`],
    ['a single-quoted printf argument', "!f() { printf 'password=%s\\n' 'hunter22'; }; f"],
    ['a printf argument the format is used again for', `!f() { printf 'password=%s\\n' "$X" hunter22; }; f`],
    ['a printf after an assignment', "!f() { LC_ALL=C printf 'password=%b' hunter22; }; f"],
    ['a printf inside a command substitution', `!f() { echo "$(printf 'password=%s' hunter22)"; }; f`],
    ['a printf inside backquotes', "!f() { echo `printf 'password=%s' hunter22`; }; f"],
    ['a here-document inside a command substitution', `!f() { echo "$(cat <<'END'\npassword=hunter22\nEND\n)"; }; f`],
    ['a here-string', '!f() { cat <<< "password=hunter22"; }; f'],
    // The second review: literal forms the first reading missed.
    ['a field name split by quotes', `!f() { echo "username=x"; echo "pass""word=hunter22"; }; f`],
    ['a field name with an escaped letter', '!f() { echo p\\assword=hunter22; }; f'],
    ['an ANSI-C quoted value', "!f() { echo password=$'hunter22'; }; f"],
    ['printf run through command', "!f() { command printf 'password=%s\\n' hunter22; }; f"],
    ['printf by its path', "!f() { /usr/bin/printf 'password=%s\\n' hunter22; }; f"],
    ['a literal --pat', '/opt/helper --pat hunter22'],
    ['a literal option of the last command of a pipe', '!cat | /opt/helper --token hunter22 2>&1'],
    ['a literal option after ||', '!true || /opt/helper --password=hunter22'],
    ['a literal option before a redirection that overwrites', '!/opt/helper --token hunter22 >| /tmp/x'],
    ['an assignment in a command substitution', `!f() { echo "$(echo password=hunter22)"; }; f`],
    ['a literal default inside a here-document', `!f() { cat <<EOF\npassword=\${TOKEN:-hunter22}\nEOF\n}; f`],
    [
      'a here-document opened on a line that goes on',
      `!f() { cat <<EOF; printf 'x=%s\\n' "$X"; }\npassword=lit\nEOF\nf`,
    ],
  ])('refuses %s', (_case, value) => {
    expect(refusal(value)).toBe('PRIVATE_GIT_INLINE_SECRET');
  });

  it.each([
    ['nested command substitutions', '$('.repeat(2000) + 'echo hi' + ')'.repeat(2000)],
    ['unclosed backquotes', '`'.repeat(4000)],
    ['unclosed double quotes', '"'.repeat(4000)],
    ['here-document operators only', '<<'.repeat(2000)],
    ['an unclosed format', "!f() { printf 'password=%s"],
  ])('reads %s without failing, and finds no literal there', (_case, value) => {
    expect(refusal(value)).toBeUndefined();
  });

  it('refuses a password in the address of an entry', () => {
    expect(refusal('osxkeychain', 'credential.https://someone:hunter22@git.example.com.helper')).toBe(
      'PRIVATE_GIT_INLINE_SECRET'
    );
    expect(refusal('someone', 'credential.https://git.example.com.username')).toBeUndefined();
  });

  it('passes non-secret custom and GCM settings in order, and refuses an inline token under a URL scope', () => {
    const entries: [string, string][] = [
      ['credential.githubaccountfiltering', 'false'],
      ['credential.https://example.invalid.customaccount', 'a b'],
      ['credential.namespace', 'x'],
    ];
    expect(gitCredentialEntries(entries)).toEqual(entries);
    expect(refusal('fixture', 'credential.https://example.invalid.token')).toBe('PRIVATE_GIT_INLINE_SECRET');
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

  describe('a secret in an entry that names a host', () => {
    const REPOSITORY = 'git+https://git.example.com/owner/demo.git@main';
    const HELPER = '!f() { echo password=hunter22; }; f';
    const read = (name: string, repository?: string) => {
      const spawn = scriptedSpawn((_spec, child) => {
        child.print(`credential.helper\nosxkeychain\0${name}\n${HELPER}\0`);
        child.exit(0);
      });
      return privateGitAccess({ spawn, user: { HOME: '/Users/someone' } }, '/tmp/work', 1000, repository);
    };

    it.each([
      ['credential.https://other.example.com.helper', 'credential.https://other.example.com.helper'],
      ['credential.https://*.example.org.helper', 'credential.https://*.example.org.helper'],
      [
        'credential.https://someone:hunter22@other.example.com:8443.helper',
        'credential.https://other.example.com:8443.helper',
      ],
    ])('leaves what %s holds out of an install from another host, and goes on', async (name, left) => {
      const { credentials } = await read(name, REPOSITORY);
      expect(credentials.map(([entry]) => entry)).toEqual(['credential.helper', left]);
      expect(JSON.stringify(credentials)).not.toContain('hunter22');
    });

    it.each([
      ['the host of the repository', 'credential.https://git.example.com.helper', REPOSITORY],
      ['a wildcard for it', 'credential.https://*.example.com.helper', REPOSITORY],
      ['no address Studio can read', 'credential.git.example.com.helper', REPOSITORY],
      ['any host', 'credential.helper', REPOSITORY],
      ['another host, when the repository is not given', 'credential.https://other.example.com.helper', undefined],
    ])('refuses one for %s', async (_case, name, repository) => {
      await expect(read(name, repository)).rejects.toMatchObject({ code: 'PRIVATE_GIT_INLINE_SECRET' });
    });
  });
});

describe('Git dependencies of a private Git install (Studio #173)', () => {
  const ROOT = 'git+https://git.example.com/org/extension.git@main';
  const scan = (dependencies?: string[], build?: string[], root = ROOT): GitDependencyScan =>
    scanGitDependencies({ ...(dependencies ? { dependencies } : {}), ...(build ? { build } : {}) }, root);
  /** A probe that answers `answer` and records what it was asked. */
  const probe = (answer = false) => vi.fn(async (_url: string) => answer);
  const decision = async (found: GitDependencyScan, isPublic = probe()): Promise<string | undefined> =>
    decidePrivateGitDependencies(found, isPublic).then(
      (): undefined => undefined,
      (error: unknown) => (error instanceof ExtensionFailure ? error.code : 'other')
    );

  it.each([
    ['SSH on another host', 'dep @ git+ssh://git@elsewhere.example/org/dep.git'],
    ['SSH on the same host', 'dep @ git+ssh://git@git.example.com/org/dep.git@v1'],
    ['the user@host:path form pip reads as SSH', 'dep @ git+git@elsewhere.example:org/dep.git'],
    ['SSH, whatever its marker says', 'dep @ git+ssh://git@elsewhere.example/org/dep.git ; sys_platform == "win32"'],
  ])('refuses a dependency over %s without probing it', async (_case, requirement) => {
    const isPublic = probe(true);
    expect(await decision(scan([requirement], []), isPublic)).toBe('PRIVATE_GIT_DEPENDENCY');
    expect(isPublic).not.toHaveBeenCalled();
  });

  it.each([
    ['HTTPS on the same host', 'dep @ git+https://git.example.com/org/dep.git'],
    ['HTTPS on the same host, in any letter case', 'Dep[extra] @ GIT+HTTPS://Git.Example.COM/org/dep.git'],
  ])('refuses a dependency over %s that cannot be read without credentials', async (_case, requirement) => {
    const isPublic = probe(false);
    expect(await decision(scan([requirement], []), isPublic)).toBe('PRIVATE_GIT_DEPENDENCY');
    expect(isPublic.mock.calls).toEqual([[requirement.slice(requirement.indexOf('@') + 2)]]);
  });

  it('installs a public dependency on the same host, such as a public fork, after one probe', async () => {
    const isPublic = probe(true);
    const fork = 'lib @ git+https://git.example.com/someone-else/lib.git@v1';
    expect(await decision(scan([fork], []), isPublic)).toBeUndefined();
    expect(isPublic.mock.calls).toEqual([['git+https://git.example.com/someone-else/lib.git@v1']]);
  });

  it.each([
    ['HTTPS on another host', 'dep @ git+https://elsewhere.example/org/dep.git'],
    ['HTTPS on the same host with a password of its own', 'dep @ git+https://bot:fixture@git.example.com/org/dep.git'],
    ['git://', 'dep @ git+git://git.example.com/org/dep.git'],
    ['a file: repository', 'dep @ git+file:///srv/dep.git'],
    ['a file: address without //', 'dep @ git+file:/srv/dep.git'],
    ['an archive address', 'dep @ https://git.example.com/dep-1.0.tar.gz'],
    ['a name and version', 'dep>=1.0'],
    ['text pip refuses itself', 'not a requirement @'],
  ])('lets %s through to the installer without probing it', async (_case, requirement) => {
    const isPublic = probe(false);
    expect(await decision(scan([requirement], [requirement]), isPublic)).toBeUndefined();
    expect(isPublic).not.toHaveBeenCalled();
  });

  it('takes the host of a root repository reached over SSH', async () => {
    const found = scan(
      ['dep @ git+https://git.example.com/org/dep.git'],
      [],
      'git+ssh://git@git.example.com/org/x.git'
    );
    expect(await decision(found)).toBe('PRIVATE_GIT_DEPENDENCY');
  });

  it('refuses build requirements too, naming each dependency and where, never its address', async () => {
    const found = scan(
      ['runtime-dep @ git+ssh://git@elsewhere.example/a.git'],
      ['setuptools>=61', 'build-dep @ git+https://git.example.com/b.git']
    );
    const failure = await decidePrivateGitDependencies(found, probe()).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'PRIVATE_GIT_DEPENDENCY',
      detail: ['runtime-dep ([project] dependencies)', 'build-dep ([build-system] requires)'],
    });
    expect(JSON.stringify(failure)).not.toContain('example');
  });

  it('goes on when the requirements cannot be read without build code, and says which', async () => {
    const found = scan(undefined, undefined);
    expect(found).toEqual({ dependencies: [], unread: ['dependencies', 'build-system'] });
    expect(await decision(found)).toBeUndefined();
  });
});

// The real Git against local HTTP servers: Studio's policy refuses plain HTTP, so the probe's
// HTTPS address is rewritten to the server here. Git sources are not offered on Windows.
describe.skipIf(process.platform === 'win32')('the credential-less probe with the real Git (Studio #173)', () => {
  let root = '';
  let address = '';
  let answer: 'public' | 'sign-in' | 'silent' = 'public';
  const server = createServer((request, response) => {
    if (answer === 'silent') return;
    if (answer === 'sign-in')
      return void response.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end();
    // A static ("dumb HTTP") server is enough for Git to list a repository.
    const parts = new URL(request.url ?? '/', 'http://x').pathname.split('/').filter((part) => part && part !== '..');
    readFile(path.join(root, 'served', ...parts)).then(
      (data) => response.writeHead(200, { 'content-type': 'text/plain' }).end(data),
      () => response.writeHead(404).end()
    );
  });
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-probe-')));
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (...args: string[]) =>
      run('git', ['-c', 'user.name=Studio Test', '-c', 'user.email=s@test.invalid', ...args], { cwd: root, env });
    await git('init', '--quiet', '--initial-branch=main', 'source');
    await git('-C', 'source', 'commit', '--quiet', '--allow-empty', '-m', 'first');
    await mkdir(path.join(root, 'served'));
    await git('clone', '--quiet', '--bare', 'source', path.join('served', 'lib.git'));
    await git('-C', path.join('served', 'lib.git'), 'update-server-info');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }, 30_000);
  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  /** The installer's environment, as Studio builds it, with the test's rewrite to the local server. */
  const installer = () => {
    const env = managementEnvironment({ PATH: '/usr/bin:/bin' }, process.platform, {
      agentDirectory: path.join(root, 'agent'),
      nativeSite: '/bundle/native-site',
      constraintsUrl: 'file:///constraints.txt',
      online: { indexUrl: 'https://index.invalid/simple/', home: root, work: root },
    });
    const count = Number(env.GIT_CONFIG_COUNT);
    return {
      env: {
        ...env,
        GIT_CONFIG_COUNT: String(count + 2),
        [`GIT_CONFIG_KEY_${count}`]: `url.${address}.insteadOf`,
        [`GIT_CONFIG_VALUE_${count}`]: 'https://git.invalid/',
        [`GIT_CONFIG_KEY_${count + 1}`]: 'protocol.http.allow',
        [`GIT_CONFIG_VALUE_${count + 1}`]: 'always',
      },
      cwd: root,
    };
  };

  it('finds a repository anyone can list public', async () => {
    answer = 'public';
    expect(await publicGitCheck({ spawn: spawnChild }, installer())('git+https://git.invalid/lib.git@main')).toBe(true);
  });

  it('finds a repository that asks for a sign-in not public, with no credential to give', async () => {
    answer = 'sign-in';
    expect(await publicGitCheck({ spawn: spawnChild }, installer())('git+https://git.invalid/lib.git')).toBe(false);
  });

  it('finds a repository that does not answer in time not public', async () => {
    answer = 'silent';
    expect(await publicGitCheck({ spawn: spawnChild }, installer(), 1000)('git+https://git.invalid/lib.git')).toBe(
      false
    );
  });
});

describe('the credential-less probe of a dependency (Studio #173)', () => {
  const INSTALLER = { env: { PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' }, cwd: '/data/staging/install-work' };
  const URL = 'git+https://git.example.com/someone-else/lib.git@v1#egg=lib';

  it('lists the repository’s HEAD in the installer’s environment, without the revision or fragment', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.print('0123 HEAD\n');
      child.exit(0);
    });
    expect(await publicGitCheck({ spawn }, INSTALLER)(URL)).toBe(true);
    expect(spawn.calls).toEqual([
      {
        command: 'git',
        args: ['-c', 'protocol.version=2', 'ls-remote', 'https://git.example.com/someone-else/lib.git', 'HEAD'],
        env: INSTALLER.env,
        cwd: INSTALLER.cwd,
      },
    ]);
  });

  it('says not public when Git asks for credentials it does not have', async () => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.complain("fatal: could not read Username for 'https://git.example.com': terminal prompts disabled\n");
      child.exit(128);
    });
    expect(await publicGitCheck({ spawn }, INSTALLER)(URL)).toBe(false);
  });

  it('says not public when the probe takes too long, and stops it', async () => {
    const spawn = scriptedSpawn(() => {});
    expect(await publicGitCheck({ spawn }, INSTALLER, 50)(URL)).toBe(false);
    expect(spawn.children[0].signals).toContain('SIGTERM');
  });

  it('probes nothing once the change is cancelled', async () => {
    const spawn = scriptedSpawn((_spec, child) => child.exit(0));
    const abort = new AbortController();
    abort.abort();
    await expect(publicGitCheck({ spawn, signal: abort.signal }, INSTALLER)(URL)).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(spawn.calls).toEqual([]);
  });

  it('probes only HTTPS addresses', async () => {
    const spawn = scriptedSpawn((_spec, child) => child.exit(0));
    expect(await publicGitCheck({ spawn }, INSTALLER)('git+http://git.example.com/lib.git')).toBe(false);
    expect(spawn.calls).toEqual([]);
  });
});

describe('a Git dependency only pip finds (Studio #173)', () => {
  const SSH = "'ssh://****@git.example.com/org/lib.git'";
  const HTTPS = 'https://git.example.com/org/lib.git';
  const UNREAD = 'fatal: could not read Username for';
  /** What pip 26 prints when `git <step>` fails for `requirement`; `words` are Git's own. */
  const failed = (requirement: string, step: string, words: string, indent = '') =>
    [
      `  ${words}`,
      '  error: subprocess-exited-with-error',
      `  × git ${step} did not run successfully.`,
      '  │ exit code: 128',
      '  ╰─> No available output.',
      '  note: This error originates from a subprocess, and is likely not a problem with pip.',
      `ERROR: Failed to build '${requirement}' when git ${step}`,
    ]
      .map((line) => indent + line)
      .join('\n') + '\npip install failed (exit 1).\n';
  const clone = (address: string) => `clone --filter=blob:none --quiet ${address} /state/pip-install-1/lib_2`;
  /** pip 26's report on another failed step: what the step printed, then pip's own last lines. */
  const report = (step: string, printed: string, ...closing: string[]) =>
    [
      '  error: subprocess-exited-with-error',
      `  × ${step} did not run successfully.`,
      '  │ exit code: 1',
      '  ╰─> [9 lines of output]',
      ...printed.split('\n').map((line) => '      ' + line),
      '      [end of output]',
      '  note: This error originates from a subprocess, and is likely not a problem with pip.',
      ...closing,
      'pip install failed (exit 1).\n',
    ].join('\n');
  /** A build that prints a line like pip's, then fails for a reason of its own. */
  const PRINTED =
    "ERROR: Failed to build 'innocent-lib' when git clone ssh://git.example.com/x\nRuntimeError: no compiler";

  it.each([
    ['over SSH, refused', failed('lib', clone(SSH), 'git@git.example.com: Permission denied (publickey).')],
    ['over SSH, to an unknown host', failed('lib', clone(SSH), 'Host key verification failed.')],
    ['over HTTPS', failed('lib', clone(HTTPS), `${UNREAD} 'https://git.example.com': terminal prompts disabled`)],
    [
      'a build requires',
      report(
        'installing build dependencies for demo',
        failed('lib', clone(SSH), 'Host key verification failed.'),
        "ERROR: Failed to build 'demo' when installing build dependencies for demo"
      ),
    ],
    [
      'the build backend adds',
      report(
        'installing backend dependencies for demo',
        failed('lib', clone(SSH), 'Host key verification failed.'),
        "ERROR: Failed to build 'demo' when installing backend dependencies"
      ),
    ],
    ['whose submodule is private', failed('lib', 'submodule update --init --recursive -q', `${UNREAD} '${HTTPS}'`)],
    [
      'whose submodule is over SSH',
      failed('lib', 'submodule update --init --recursive -q', "fatal: transport 'ssh' not allowed"),
    ],
  ])('names one that needs the user’s Git access: %s', (_case, output) => {
    expect(dependencyNeedingGitAccess(output)).toBe('lib');
  });

  it.each([
    ['the repository being installed, over SSH', failed('git+ssh://****@h/r.git', clone(SSH), 'Permission denied')],
    ['the repository being installed, over HTTPS', failed(`git+${HTTPS}`, clone(HTTPS), `${UNREAD} 'https://h'`)],
    ['a repository that is not there', failed('lib', clone(HTTPS), `fatal: repository '${HTTPS}' not found`)],
    ['a host that does not answer', failed('lib', clone(HTTPS), `fatal: unable to access '${HTTPS}': timed out`)],
    [
      'a build that prints the line while it lists its requirements',
      report(
        'Getting requirements to build wheel',
        PRINTED,
        "ERROR: Failed to build 'git+file:/r' when getting requirements to build wheel"
      ),
    ],
    [
      'a build that prints the line while it writes its metadata',
      report(
        'Preparing metadata (pyproject.toml)',
        PRINTED,
        'error: metadata-generation-failed',
        '',
        '× Encountered …'
      ),
    ],
    [
      'a build that prints the line while it builds the wheel',
      report(
        'Building wheel for demo (pyproject.toml)',
        PRINTED,
        '  ERROR: Failed building wheel for demo',
        'Failed to build demo',
        'error: failed-wheel-build-for-install'
      ),
    ],
    ['a dependency conflict', 'ERROR: ResolutionImpossible: for help visit https://pip.pypa.io/'],
    ['no output', ''],
  ])('leaves other failures to their own message: %s', (_case, output) => {
    expect(dependencyNeedingGitAccess(output)).toBeUndefined();
  });
});

describe('private Git diagnostics', () => {
  it.each([
    ["fatal: Authentication failed for 'fixture-value'", 'authentication'],
    ["fatal: repository 'fixture-value' not found", 'repository'],
    ["fatal: couldn't find remote ref fixture-value", 'revision'],
    ["fatal: unable to access 'fixture-value': Could not resolve host: example.invalid", 'network'],
    ['remote: fixture-value', 'withheld'],
  ])('returns a value-free fixed classification for %s', async (line, expected) => {
    const spawn = scriptedSpawn((_spec, child) => {
      child.complain(line);
      child.exit(1);
    });
    const result = await runPrivateGit(spawn, { command: 'git', args: [], env: {} }, { timeoutMs: 1000 });
    expect(result.gitDiagnostic).toBe(expected);
    expect(result.output).toBe('');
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
    return runPrivateGit(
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
        input: 'protocol=https\nhost=git.example.com\n\n',
      }
    );
  };
  const helper = async (name: string, body: string): Promise<string> => {
    const file = path.join(root, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };

  it.each([
    ['username=사용자\npassword=fixture\n\nquit=true\n', 0],
    ['username=사용자\npassword=fixture', 0],
    ['capability[]=authtype\nwwwauth[]=first\nwwwauth[]=second\nusername=사용자\npassword=fixture\n', 37],
  ])(
    'preserves Git’s response for a real helper, including blank lines, EOF and nonzero exit',
    async (reply, status) => {
      const file = await helper('framing', `printf '%s' '${reply}'\necho fixture-stderr >&2\nexit ${status}`);
      const observed = await fill([['credential.helper', file]]);
      const plain = await runToExit(
        spawnChild,
        {
          command: 'git',
          args: ['-c', `credential.helper=${file}`, 'credential', 'fill'],
          env: online(access([])),
          cwd: root,
        },
        { timeoutMs: 10000, input: 'protocol=https\nhost=git.example.com\n\n' }
      );
      expect(observed.stdout).toBe(plain.stdout);
      expect(observed.code).toBe(plain.code);
      expect(observed.output).toBe('');
      // Git may ignore a helper's status; check the command it invokes as well.
      const command = gitCredentialEntries([['credential.helper', file]])[0][1].slice(1) + ' get';
      const direct = await runToExit(
        spawnChild,
        { command: '/bin/sh', args: ['-c', command], env: {}, cwd: root },
        { timeoutMs: 10000 }
      );
      expect(direct.code).toBe(status);
      expect(direct.stdout).toBe(reply);
      expect(direct.output).toBe(reply);
    }
  );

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

  it('preserves empty helper resets', () => {
    expect(gitCredentialEntries([['credential.helper', '']])).toEqual([['credential.helper', '']]);
  });

  /** Studio's network Git environment for a run in `scratch`, with these user helpers. */
  const runEnvironment = (scratch: string, helpers: string[]) =>
    managementEnvironment({ PATH: '/usr/bin:/bin' }, process.platform, {
      agentDirectory: path.join(root, 'agent'),
      nativeSite: '/bundle/native-site',
      constraintsUrl: 'file:///constraints.txt',
      online: {
        indexUrl: 'https://index.invalid/simple/',
        home: path.join(scratch, 'home'),
        work: path.join(scratch, 'work'),
        access: { privateGit: { credentials: helpers.map((value): [string, string] => ['credential.helper', value]) } },
      },
    });
  const credential = (
    env: Record<string, string>,
    cwd: string,
    operation: string,
    input: string,
    args: string[] = []
  ) =>
    runPrivateGit(
      spawnChild,
      { command: 'git', args: [...args, 'credential', operation], env, cwd },
      { timeoutMs: 20_000, input }
    );

  it('keeps Git’s own store and cache from writing into the run’s HOME or working directory', async () => {
    const scratch = path.join(root, 'storing');
    const [home, work, cwd, control] = ['home', 'work', 'cwd', 'control'].map((name) => path.join(scratch, name));
    await Promise.all([home, work, cwd, control].map((directory) => mkdir(directory, { recursive: true })));
    const operations = path.join(root, 'operations.log');
    const recorder = await helper(
      'operation-recorder',
      `echo "$1" >> '${operations}'\ncat > /dev/null\necho username=someone\necho password=stand-in-5e3`
    );
    const execPath = (await run('git', ['--exec-path'])).stdout.trim();
    const env = runEnvironment(scratch, [
      recorder,
      // `~/.git-credentials` of the run's HOME, a path relative to Git's working directory, the
      // cache daemon's default socket under HOME, and the built-in helper by its path.
      'store',
      'store --file relative-credentials',
      'cache --timeout=5',
      path.join(execPath, 'git-credential-store'),
    ]);
    const filled = await credential(env, cwd, 'fill', 'protocol=https\nhost=git.example.com\n\n');
    expect(filled.stdout).toContain('password=stand-in-5e3');
    // What Git does after the credential worked, and after it was refused.
    await credential(env, cwd, 'approve', filled.stdout);
    await credential(env, cwd, 'reject', filled.stdout);
    const written = await readdir(scratch, { recursive: true, withFileTypes: true });
    expect(written.filter((entry) => !entry.isDirectory()).map((entry) => entry.name)).toEqual([]);
    // Every other helper gets Git's operations as Git sends them, `store` included.
    expect((await readFile(operations, 'utf8')).split('\n')).toEqual(['get', 'store', 'erase', '']);
    // The control: Git itself, given the same storing helper directly, writes the file there.
    await credential({ ...env, HOME: control }, cwd, 'approve', filled.stdout, ['-c', 'credential.helper=store']);
    expect(await readFile(path.join(control, '.git-credentials'), 'utf8')).toContain('stand-in-5e3');
  });

  /** Studio's network Git environment for a run in `scratch`, whose helpers have the user's `home`. */
  const usersEnvironment = (scratch: string, home: string, helpers: string[]) =>
    managementEnvironment({ PATH: '/usr/bin:/bin' }, process.platform, {
      agentDirectory: path.join(root, 'agent'),
      nativeSite: '/bundle/native-site',
      constraintsUrl: 'file:///constraints.txt',
      online: {
        indexUrl: 'https://index.invalid/simple/',
        home: path.join(scratch, 'home'),
        work: path.join(scratch, 'work'),
        access: {
          privateGit: {
            credentials: helpers.map((value): [string, string] => ['credential.helper', value]),
            helperHome: { HOME: home },
          },
        },
      },
    });
  const directories = async (name: string) => {
    const scratch = path.join(root, name);
    const [home, work, cwd, user] = ['home', 'work', 'cwd', "the user's home"].map((entry) =>
      path.join(scratch, entry)
    );
    await Promise.all([home, work, cwd, user].map((directory) => mkdir(directory, { recursive: true })));
    return { scratch, home, work, cwd, user };
  };
  const REQUEST = 'protocol=https\nhost=git.example.com\n\n';

  it('gives the user’s HOME to the helper alone, so it finds what it finds in a terminal', async () => {
    const { scratch, home, cwd, user } = await directories('users-home');
    const seen = path.join(scratch, 'seen');
    const recorder = await helper(
      'home-recorder',
      `echo "$HOME|\${XDG_CONFIG_HOME-unset}" >> '${seen}'\ncat > /dev/null`
    );
    await writeFile(path.join(user, '.git-credentials'), 'https://someone:stand-in-91b@git.example.com\n');
    const env = usersEnvironment(scratch, user, [recorder, 'store', 'store --file relative-credentials']);
    const filled = await credential(env, cwd, 'fill', REQUEST);
    // Git's own `store` found the user's file. Git itself, which starts it, has the run's HOME.
    expect(filled.stdout).toContain('password=stand-in-91b');
    expect(await readFile(seen, 'utf8')).toBe(`${user}|unset\n`);
    expect(env.HOME).toBe(home);
    // What Git approves goes to that file too, and nothing stays in the run.
    await credential(env, cwd, 'approve', filled.stdout.replace('stand-in-91b', 'stand-in-new'));
    expect(await readFile(path.join(user, '.git-credentials'), 'utf8')).toContain('stand-in-new');
    expect([...(await readdir(home)), ...(await readdir(cwd))]).toEqual([]);
  });

  it.each(['get', 'store'])(
    'stops a helper that hangs on %s after a minute, and says so',
    async (operation) => {
      const { scratch, home, cwd, user } = await directories(`hanging-${operation}`);
      const pid = path.join(scratch, 'pid');
      const hanging = await helper(
        `hanging-helper-${operation}`,
        `test "$1" = ${operation} || exec cat > /dev/null\necho $$ > '${pid}'\nexec sleep 300`
      );
      const env = usersEnvironment(scratch, user, [hanging]);
      const [args, input] =
        operation === 'get' ? [['fill'], REQUEST] : [['approve'], REQUEST.trimEnd() + '\nusername=u\npassword=p\n\n'];
      // Only the clock that measures the helper moves, and only once the helper runs, so the test
      // depends on no machine's speed.
      const now = performance.now.bind(performance);
      let ahead = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + ahead);
      try {
        let result: Awaited<ReturnType<typeof runPrivateGit>> | undefined;
        const run = runPrivateGit(
          spawnChild,
          { command: 'git', args: ['credential', ...args], env, cwd },
          { timeoutMs: 80_000, input },
          { home }
        ).then((answer) => (result = answer));
        const running = await vi.waitFor(
          async () => {
            const id = Number(await readFile(pid, 'utf8'));
            expect(id).toBeGreaterThan(0);
            return id;
          },
          { timeout: 40_000 }
        );
        // Another minute at every look: Studio sees the helper at one and the time it took at a later one.
        await vi.waitFor(
          () => {
            ahead += HELPER_TIMEOUT_MS;
            expect(result).toBeDefined();
          },
          { timeout: 30_000, interval: 200 }
        );
        expect(await run).toMatchObject({
          gitDiagnostic: 'helperTimeout',
          cancelled: false,
          timedOut: false,
          output: '',
        });
        // The helper went with the Git that waited for it.
        await vi.waitFor(() => expect(() => process.kill(running, 0)).toThrow(), { timeout: 10_000 });
      } finally {
        clock.mockRestore();
      }
    },
    90_000
  );

  it('gives a slow helper its time, and does not count one that is gone', async () => {
    const { scratch, home, cwd, user } = await directories('slow');
    const slow = await helper('slow-helper', 'cat > /dev/null\nsleep 2\necho username=u\necho password=stand-in-c0f');
    const env = usersEnvironment(scratch, user, [slow]);
    // Left by a helper whose shell was killed: no process has this id.
    await writeFile(path.join(home, '.studio-helper-2147483646'), '');
    const result = await runPrivateGit(
      spawnChild,
      { command: 'git', args: ['credential', 'fill'], env, cwd },
      { timeoutMs: 60_000, input: REQUEST },
      { home, timeoutMs: 25_000 }
    );
    expect(result.stdout).toContain('password=stand-in-c0f');
    const gone = scriptedSpawn((_spec, child) => void setTimeout(() => child.exit(0), 700));
    expect(
      (await runPrivateGit(gone, { command: 'git', args: [], env }, { timeoutMs: 5000 }, { home, timeoutMs: 100 })).code
    ).toBe(0);
  });

  it('passes Git’s store to store --file with an absolute path, as Git does', async () => {
    const scratch = path.join(root, 'stored-file');
    await Promise.all(
      ['home', 'work', 'cwd', 'user'].map((name) => mkdir(path.join(scratch, name), { recursive: true }))
    );
    const file = path.join(scratch, 'user', 'credentials');
    const answer = await helper(
      'answering-helper',
      'cat > /dev/null\necho username=someone\necho password=stand-in-7a1'
    );
    const env = runEnvironment(scratch, [answer, `store --file ${file}`]);
    const filled = await credential(env, path.join(scratch, 'cwd'), 'fill', 'protocol=https\nhost=git.example.com\n\n');
    await credential(env, path.join(scratch, 'cwd'), 'approve', filled.stdout);
    expect(await readFile(file, 'utf8')).toContain('stand-in-7a1');
  });

  /** A `cache` daemon with a socket of its own, and the way to talk to it as Git does outside Studio. */
  const cacheIn = async (name: string) => {
    // Short: a socket's path has a length limit.
    const scratch = path.join(root, name);
    const socket = path.join(scratch, 's', 'c');
    await Promise.all(['home', 'work', 'cwd'].map((entry) => mkdir(path.join(scratch, entry), { recursive: true })));
    await mkdir(path.dirname(socket), { mode: 0o700 });
    const cache = (operation: string, input: string) =>
      runToExit(
        spawnChild,
        {
          command: 'git',
          args: ['credential-cache', '--socket', socket, operation],
          env: { PATH: '/usr/bin:/bin', HOME: path.join(scratch, 'home') },
          cwd: scratch,
        },
        { timeoutMs: 20_000, input }
      );
    return { scratch, cwd: path.join(scratch, 'cwd'), socket, cache };
  };
  const HOST = 'protocol=https\nhost=h.example\n';

  it('passes Git’s store to a cache with its own socket, as Git does', async () => {
    const { scratch, cwd, socket, cache } = await cacheIn('q');
    const answer = await helper('cached-helper', 'cat > /dev/null\necho username=someone\necho password=stand-in-c4d');
    try {
      const env = runEnvironment(scratch, [`cache --socket ${socket}`, answer]);
      const filled = await credential(env, cwd, 'fill', `${HOST}\n`);
      await credential(env, cwd, 'approve', filled.stdout);
      expect((await cache('get', `${HOST}\n`)).stdout).toContain('password=stand-in-c4d');
    } finally {
      await cache('exit', '');
    }
  });

  it('keeps a credential a helper refreshed during get in a cache with its own socket', async (context) => {
    const { scratch, cwd, socket, cache } = await cacheIn('r');
    // Git hands on `password_expiry_utc` since 2.40 and `oauth_refresh_token` since 2.41. Before (Xcode
    // 16 has 2.39) no helper can refresh through it. A Git that does not run at all is a failure here.
    const echoed = await credential(
      runEnvironment(scratch, []),
      cwd,
      'fill',
      `${HOST}username=u\npassword=p\noauth_refresh_token=R\n\n`
    );
    expect(echoed).toMatchObject({ code: 0, stdout: expect.stringContaining('password=p') });
    context.skip(!echoed.stdout.includes('oauth_refresh_token=R'), 'this Git knows no refresh tokens');
    // Like git-credential-oauth: given an expired token's refresh token R1, it answers a new
    // token and a new refresh token, which only Git's store then keeps.
    const refresher = await helper(
      'refreshing-helper',
      `test "$1" = get || exit 0\ninput=$(cat)\ncase "$input" in\n  *oauth_refresh_token=R1*) printf 'password=NEW\\npassword_expiry_utc=9999999999\\noauth_refresh_token=R2\\n' ;;\nesac`
    );
    try {
      await cache('store', `${HOST}username=u\npassword=OLD\npassword_expiry_utc=1\noauth_refresh_token=R1\n`);
      const env = runEnvironment(scratch, [`cache --socket ${socket}`, refresher]);
      const filled = await credential(env, cwd, 'fill', `${HOST}\n`);
      expect(filled.stdout).toContain('password=NEW');
      await credential(env, cwd, 'approve', filled.stdout);
      const kept = (await cache('get', `${HOST}\n`)).stdout;
      expect(kept).toContain('password=NEW');
      expect(kept).toContain('oauth_refresh_token=R2');
    } finally {
      await cache('exit', '');
    }
  });
});
