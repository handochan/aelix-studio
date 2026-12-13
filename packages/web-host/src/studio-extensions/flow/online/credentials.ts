import path from 'node:path';
import { runToExit } from '../../process.js';
import { ExtensionFailure } from '../../types.js';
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
  /**
   * What the entries' values look like in output, raw and in the forms a tool may print them
   * in (`credentialSecrets`). Every run that gets the entries masks these.
   */
  secrets?: string[];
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
  const result = await runToExit(
    context.spawn,
    { command: 'git', args: ['config', '--null', '--get-regexp', '^credential\\.'], env, cwd },
    { timeoutMs, signal: context.signal, tailLimit: OUTPUT_LIMIT }
  );
  if (result.cancelled) throw new ExtensionFailure('CANCELLED');
  // Exit 1 means no entry; anything else, or output that may have been cut, means none is used.
  if (result.code === 0 && result.output.length < OUTPUT_LIMIT)
    access.credentials = parseCredentialEntries(result.output);
  refuseInlineSecrets(access.credentials);
  access.secrets = credentialSecrets(access.credentials);
  return access;
}

/** Shorter pieces of a value are syntax or flags, not secrets: masking them would hide every message. */
const SECRET_MINIMUM = 4;

/** Whole values that are Git's own words for true and false. */
const GIT_WORDS = new Set(['true', 'false', 'yes', 'no', 'on', 'off']);

/** Where the pieces of a value end: whitespace, quotes, and shell or assignment punctuation. */
const PIECE_END = /[\s'"`=;|&(){}<>,$!\\]+/;

/** A `credential.helper` or `credential.<url>.helper` entry: a command Git runs. */
const HELPER = /^credential\.(?:.+\.)?helper$/i;

/** A URL that carries a password in its user information. */
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;

/**
 * A password or token written as a literal into a command: `password=…`, `--token …` and the
 * like, where what follows is not a variable or command the shell expands when the helper runs.
 */
const SECRET_WORD = '(?:password|passwd|token|secret|api[-_]?key|access[-_]?key)';
const INLINE_SECRET = new RegExp(
  `(?:^|[\\s'"{;(!])(?:${SECRET_WORD}=|--${SECRET_WORD}[=\\s]+)['"]?(?![$\`'"\\s]|$)`,
  'i'
);

/**
 * Refuse credential entries that carry a secret in the setting itself. Git passes the entries
 * to every process of the installer (they are environment variables), so a secret written into
 * one would be readable by the build and could appear in what it prints in any form. A secret a
 * helper fetches from a store when Git asks for it never enters the environment.
 *
 * @throws ExtensionFailure `PRIVATE_GIT_INLINE_SECRET`; the detail names no value.
 */
export function refuseInlineSecrets(entries: readonly [string, string][]): void {
  for (const [name, value] of entries) {
    const inline =
      URL_PASSWORD.test(name) ||
      URL_PASSWORD.test(value) ||
      (HELPER.test(name) && (INLINE_SECRET.test(value) || (value.startsWith('!') && /<<|\r/.test(value))));
    if (inline)
      throw new ExtensionFailure('PRIVATE_GIT_INLINE_SECRET', [
        'a Git credential setting holds a password or token in the setting itself, or a helper Studio cannot run with its messages withheld',
      ]);
  }
}

/**
 * The forms a piece of a value can take in output: as written, inside a JSON or shell string,
 * percent-encoded, and in Base64 (standard and URL-safe) at each of the three byte alignments
 * it can have inside a longer encoded text (an `Authorization: Basic` header, say), keeping
 * only the characters that depend on the piece alone.
 */
function derivedForms(piece: string): string[] {
  const forms = new Set([
    piece,
    JSON.stringify(piece).slice(1, -1),
    // Shell quoting, and the escaping of every other character (`re.escape`, `printf %q`).
    piece.replace(/[^\w\-.,:/@%+=]/g, '\\$&'),
    piece.replace(/[^\w]/g, '\\$&'),
  ]);
  const encoded = encodeURIComponent(piece);
  forms.add(encoded);
  forms.add(encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  for (const alphabet of ['base64', 'base64url'] as const)
    for (const shift of [0, 1, 2]) {
      const bytes = Buffer.concat([Buffer.alloc(shift), Buffer.from(piece, 'utf8')]);
      const core = bytes.toString(alphabet).slice([0, 2, 3][shift], Math.floor((bytes.length * 8) / 6));
      if (core.length >= 6) forms.add(core);
    }
  return [...forms].filter((form) => form.length >= SECRET_MINIMUM && !/\s/.test(form));
}

/**
 * What the values of private Git's credential entries look like in output: every piece of a
 * value (`PIECE_END`) of at least four characters, and every whitespace-free word of it, in each
 * of its derived forms. Names are not included: a URL in a name is the address of the
 * repository, which messages need, and the user information in it is masked as in every URL.
 * Git's own words for true and false are no secret.
 */
export function credentialSecrets(entries: readonly [string, string][]): string[] {
  const pieces = new Set<string>();
  for (const [, value] of entries) {
    if (GIT_WORDS.has(value.trim().toLowerCase())) continue;
    for (const word of value.split(/\s+/)) {
      pieces.add(word);
      for (const piece of word.split(PIECE_END)) pieces.add(piece);
    }
  }
  const secrets = new Set<string>();
  for (const piece of pieces)
    if (piece.length >= SECRET_MINIMUM) for (const form of derivedForms(piece)) secrets.add(form);
  return [...secrets];
}

/**
 * A credential helper as Git should run it for an installer: the same command, with its own
 * error output discarded. A helper's diagnostics are its own text, which can hold what it read
 * from its store in any form; Git's messages about the helper (it failed, it gave nothing) still
 * show. Git runs the result through the shell with the operation appended, as for any `!`
 * helper: the helper still gets `get`, `store` or `erase` as its argument, and stdin and stdout
 * as before. An empty value (the reset) stays empty.
 *
 * See gitcredentials(7), "Custom helpers": `!` is a shell snippet, an absolute path runs as
 * written, any other name gets `git credential-` before it.
 */
export function quietHelper(value: string): string {
  if (value === '') return value;
  const command = value.startsWith('!')
    ? value.slice(1)
    : path.posix.isAbsolute(value)
      ? value
      : `git credential-${value}`;
  return `!studio_quiet_helper() {\n${command} "$@"\n} 2>/dev/null; studio_quiet_helper`;
}

/** The entries as an installer's Git gets them: helpers run quietly (`quietHelper`). */
export function installerCredentials(entries: readonly [string, string][]): [string, string][] {
  return entries.map(([name, value]) => [name, HELPER.test(name) ? quietHelper(value) : value]);
}
