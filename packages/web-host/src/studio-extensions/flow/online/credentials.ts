import path from 'node:path';
import { runToExit, type RunOptions, type RunResult, type Spawn, type SpawnSpec } from '../../process.js';
import { ExtensionFailure, type PrivateGitDiagnostic } from '../../types.js';
import type { FlowContext } from '../candidate.js';

/**
 * What private Git (Studio #32 1b, off by default) lets a git install use, and nothing more:
 *
 * - the user's SSH agent (`SSH_AUTH_SOCK`) and the user's own SSH configuration and keys, which
 *   OpenSSH finds through the account database whatever `HOME` says;
 * - the Git credential helpers the user configured (`credential.*` of the user's system and
 *   global Git configuration, copied one by one; no other Git setting is taken);
 * - on Linux, the session bus (`DBUS_SESSION_BUS_ADDRESS`) that secret-service helpers talk to.
 *
 * The installer keeps its private `HOME`, so `~/.netrc`, `~/.gitconfig` as a whole, pip's
 * configuration and the user's build configuration stay out. A helper that finds its store
 * through `HOME` (`store` or `cache` without an explicit file or socket) therefore finds nothing.
 */
export type PrivateGitAccess = {
  sshAuthSock?: string;
  dbusSessionBusAddress?: string;
  /** `credential.*` entries in the order Git read them: name, value. */
  credentials: [string, string][];
};

/** The only variables of the user's environment the helper keeps for private Git. */
const PRIVATE_GIT_VARIABLES = ['HOME', 'XDG_CONFIG_HOME', 'SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS'] as const;

const ENTRY_LIMIT = 64;
const OUTPUT_LIMIT = 256 * 1024;

/**
 * Pick the variables private Git may use from the user's environment. Windows gets none:
 * git installs are not offered there yet.
 */
export function privateGitEnvironment(source: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const picked: Record<string, string> = {};
  if (platform === 'win32') return picked;
  for (const name of PRIVATE_GIT_VARIABLES) {
    const value = source[name];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) picked[name] = value;
  }
  // macOS keychain helpers need no bus; only Linux secret-service helpers do.
  if (platform !== 'linux') delete picked.DBUS_SESSION_BUS_ADDRESS;
  return picked;
}

/**
 * Parse `git config --null --get-regexp` output: `name\nvalue\0`, or `name\0` for a name
 * written without a value, which Git reads as true.
 */
export function parseCredentialEntries(output: string): [string, string][] {
  const entries: [string, string][] = [];
  for (const record of output.split('\0')) {
    if (record === '') continue;
    const end = record.indexOf('\n');
    const name = end < 0 ? record : record.slice(0, end);
    const value = end < 0 ? 'true' : record.slice(end + 1);
    if (!/^credential\.[^\n]+$/i.test(name) || name.length > 1024 || value.length > 4096) continue;
    entries.push([name, value]);
    if (entries.length === ENTRY_LIMIT) break;
  }
  return entries;
}

/**
 * Read the user's credential configuration as the Git pip runs (`git` on `/usr/bin:/bin`)
 * sees it, with the user's `HOME`, from a directory of the candidate where no repository is
 * found: the system and global files and what they include, never a repository's.
 *
 * Git is asked for values only; no helper runs. A Git that cannot answer leaves no helper.
 */
export async function privateGitAccess(
  context: Pick<FlowContext, 'spawn' | 'signal' | 'user'>,
  cwd: string,
  timeoutMs: number
): Promise<PrivateGitAccess> {
  const user = context.user ?? {};
  const access: PrivateGitAccess = { credentials: [] };
  if (user.SSH_AUTH_SOCK) access.sshAuthSock = user.SSH_AUTH_SOCK;
  if (user.DBUS_SESSION_BUS_ADDRESS) access.dbusSessionBusAddress = user.DBUS_SESSION_BUS_ADDRESS;
  if (!user.HOME) return access;
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME: user.HOME,
    LC_ALL: 'C',
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    GIT_TERMINAL_PROMPT: '0',
  };
  if (user.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = user.XDG_CONFIG_HOME;
  const result = await runPrivateGit(
    context.spawn,
    { command: 'git', args: ['config', '--null', '--get-regexp', '^credential\\.'], env, cwd },
    { timeoutMs, signal: context.signal, tailLimit: OUTPUT_LIMIT }
  );
  if (result.cancelled) throw new ExtensionFailure('CANCELLED');
  // Exit 1 means no entry; anything else, or output that may have been cut, means none is used.
  if (result.code === 0 && result.stdout.length < OUTPUT_LIMIT)
    access.credentials = parseCredentialEntries(result.stdout);
  refuseInlineSecrets(access.credentials);
  return access;
}

const HELPER = /^credential\.(?:.+\.)?helper$/i;
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;
// Match only credential-bearing names, so an unrelated switch cannot consume the next option.
const SECRET_NAME = '(?:[\\w-]*?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key)|credential)';
const SECRET_FIELD = new RegExp('^' + SECRET_NAME + '$', 'i');
const ASSIGNMENT = new RegExp(`(?:^|[\\s;{(!])(['"]?)(?:--${SECRET_NAME}[= \\t]+|${SECRET_NAME}=)`, 'gi');
const DEFAULT_VALUE = /\$\{(\w+):?[-=]([^}]+)\}/g;

function hasInlineSecret(command: string): boolean {
  // A default in TOKEN_FILE describes a path. A literal default in TOKEN is a credential.
  for (const [, name, value] of command.matchAll(DEFAULT_VALUE))
    if (SECRET_FIELD.test(name) && !/^[$`]/.test(value)) return true;
  for (const match of command.matchAll(ASSIGNMENT)) {
    const rest = command.slice(match.index + match[0].length);
    // Quotes may surround the whole assignment or just the value. Whitespace inside
    // quotes is part of the credential, and a single-quoted dollar sign is literal.
    const quote = match[1] || (/^['"]/.test(rest) ? rest[0] : '');
    const start = quote && !match[1] ? 1 : 0;
    const end = quote ? rest.indexOf(quote, start) : rest.search(/[\s'";]/);
    const value = rest.slice(start, end < 0 ? undefined : end);
    if (!value) continue;
    if (quote === "'" || !/^[$`]/.test(value)) return true;
    for (const [, , fallback] of value.matchAll(DEFAULT_VALUE)) if (!/^[$`]/.test(fallback)) return true;
  }
  // In a here-document whitespace and quotes after '=' are field data. With a quoted
  // delimiter even a leading '$' is a literal, not a lookup in a credential store.
  if (command.includes('<<')) {
    const quoted = /<<-?\s*['"\\]/.test(command);
    for (const [, field, value] of command.matchAll(/^\t*([\w-]+)=(.+)$/gm))
      if (SECRET_FIELD.test(field) && (quoted || !/^[$`]/.test(value))) return true;
  }
  return false;
}

/** Refuse settings with an inline credential before any helper or installer runs. */
function refuseInlineSecrets(entries: readonly [string, string][]): void {
  for (const [name, value] of entries) {
    const field = name.slice(name.lastIndexOf('.') + 1);
    if (
      URL_PASSWORD.test(name) ||
      URL_PASSWORD.test(value) ||
      (value !== '' && SECRET_FIELD.test(field)) ||
      (HELPER.test(name) && hasInlineSecret(value))
    )
      throw new ExtensionFailure('PRIVATE_GIT_INLINE_SECRET');
  }
}

/** Git appends the operation to this command. Redirect once in that shell; stdout and status belong to the helper. */
function quietHelper(value: string): string {
  if (!value) return value;
  const command = value.startsWith('!')
    ? value.slice(1)
    : path.posix.isAbsolute(value)
      ? value
      : `git credential-${value}`;
  // Git appends the operation, then uses the complete command as sh -c's $0, with no $@.
  const prefix = "'" + (command + ' ').replaceAll("'", "'\\''") + "'";
  return `!f() { exec /bin/sh -c "$1$2" "$1$2" 2>/dev/null; }; f ${prefix}`;
}

/** The validated settings in Git order, with only helper stderr redirected. For Studio's network Git environment. */
export function gitCredentialEntries(entries: readonly [string, string][]): [string, string][] {
  refuseInlineSecrets(entries);
  return entries.map(([name, value]) => [name, HELPER.test(name) ? quietHelper(value) : value]);
}

function classifyGitFailure(text: string): PrivateGitDiagnostic {
  if (
    /^(?:warning: invalid credential line:|fatal: (?:bad boolean config value .* for '(?:quit|continue)'|credential helper .* told us to quit))/im.test(
      text
    )
  )
    return 'helper';
  if (
    /^fatal: (?:Authentication failed for |could not read (?:Username|Password) for )|^[^\n]+: Permission denied \(publickey[,)]/im.test(
      text
    )
  )
    return 'authentication';
  if (/^fatal: repository '[^\n]+' (?:not found|does not exist)$/im.test(text)) return 'repository';
  if (/^fatal: (?:couldn't find remote ref |remote error: upload-pack: not our ref )/im.test(text)) return 'revision';
  if (
    /^fatal: unable to access '[^\n]+': (?:Could not resolve (?:host|proxy)|Failed to connect|Connection timed out)|^ssh: (?:Could not resolve hostname|connect to host .*: (?:Connection refused|Operation timed out))/im.test(
      text
    )
  )
    return 'network';
  return 'withheld';
}

type PrivateGitResult = RunResult & { gitDiagnostic?: PrivateGitDiagnostic };

/** Run private Git with a bounded, process-local diagnostic tail. Only stdout is available for protocol parsing. */
export async function runPrivateGit(
  spawn: Spawn,
  spec: SpawnSpec,
  options: Pick<RunOptions, 'timeoutMs' | 'signal' | 'tailLimit' | 'input'>
): Promise<PrivateGitResult> {
  try {
    const result = await runToExit(spawn, spec, options);
    return {
      ...result,
      output: '',
      ...(result.code === 0 || result.timedOut || result.cancelled
        ? {}
        : { gitDiagnostic: classifyGitFailure(result.output) }),
    };
  } catch {
    // A process adapter's exception can include argv, the environment, or output.
    throw new ExtensionFailure('GIT_FETCH_FAILED', [], undefined, 'withheld');
  }
}
