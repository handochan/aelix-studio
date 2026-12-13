import { mkdir, writeFile } from 'node:fs/promises';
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
  /** A value cannot be masked reliably: runs that get the entries show `WITHHELD_OUTPUT` instead. */
  withhold?: true;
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
  access.credentials = passedCredentials(access.credentials);
  refuseInlineSecrets(access.credentials);
  const { secrets, withhold } = credentialSecrets(access.credentials);
  access.secrets = secrets;
  if (withhold) access.withhold = true;
  return access;
}

/** Shorter pieces of a helper command are syntax or flags, not secrets: masking them would hide every message. */
const SECRET_MINIMUM = 4;

/**
 * The `credential.*` settings private Git passes on, by their last name part (lower-cased, as
 * Git reports names): Git's own (gitcredentials(7)) and Git Credential Manager's documented
 * ones, without those that hold a proxy address or write a trace. Any other entry is dropped:
 * Git does not read it, and it could hold anything.
 */
const PASSED_SETTINGS = new Set([
  'helper',
  'username',
  'usehttppath',
  'interactive',
  'protectprotocol',
  'sanitizeprompt',
  // Git Credential Manager.
  'credentialstore',
  'cacheoptions',
  'plaintextstorepath',
  'gpgpassstorepath',
  'namespace',
  'provider',
  'authority',
  'guiprompt',
  'guisoftwarerendering',
  'autodetecttimeout',
  'allowwindowsauth',
  'githubauthmodes',
  'gitlabauthmodes',
  'bitbucketauthmodes',
  'azreposcredentialtype',
  'msauthflow',
  'msauthusebroker',
  'msauthusedefaultaccount',
]);

/** The last name part of a setting: `credential.<url>.helper` → `helper`. */
const settingName = (name: string): string => name.slice(name.lastIndexOf('.') + 1).toLowerCase();

/** Where the pieces of a value end: whitespace, quotes, and shell, option or assignment punctuation. */
const PIECE_END = /[\s'"`=;|&(){}<>,$!:\\]+/;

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

/** The entries private Git passes on (`PASSED_SETTINGS`), in their order. */
export function passedCredentials(entries: readonly [string, string][]): [string, string][] {
  return entries.filter(([name]) => PASSED_SETTINGS.has(settingName(name)));
}

/**
 * Refuse credential entries that carry a secret in the setting itself: a password in the user
 * information of a URL (in a name or a value), and a password or token written literally into a
 * helper command. A secret a helper reads from its store when Git asks never enters a setting.
 *
 * @throws ExtensionFailure `PRIVATE_GIT_INLINE_SECRET`; the detail names no value.
 */
export function refuseInlineSecrets(entries: readonly [string, string][]): void {
  for (const [name, value] of entries) {
    const inline =
      URL_PASSWORD.test(name) || URL_PASSWORD.test(value) || (HELPER.test(name) && INLINE_SECRET.test(value));
    if (inline)
      throw new ExtensionFailure('PRIVATE_GIT_INLINE_SECRET', [
        'a Git credential setting holds a password or token in the setting itself',
      ]);
  }
}

/** JSON escaping as Python writes it by default (`ensure_ascii`): every non-ASCII character as `\uXXXX`. */
const asciiJson = (piece: string): string =>
  JSON.stringify(piece)
    .slice(1, -1)
    .replace(/[\u0080-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * The forms a piece of a value can take in output: as written, inside a JSON string (as
 * JavaScript and as Python write it), shell-escaped, percent-encoded, and in Base64 (standard
 * and URL-safe) at each of the three byte alignments it can have inside a longer encoded text
 * (an `Authorization: Basic` header, say), keeping only the characters that depend on the piece
 * alone.
 */
function derivedForms(piece: string): string[] {
  const forms = new Set([
    piece,
    JSON.stringify(piece).slice(1, -1),
    asciiJson(piece),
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
      forms.add(bytes.toString(alphabet).slice([0, 2, 3][shift], Math.floor((bytes.length * 8) / 6)));
    }
  return [...forms].filter((form) => form.length >= SECRET_MINIMUM && !/\s/.test(form));
}

/** Git's words for true and false, and numbers: what a boolean or numeric setting holds. */
const PLAIN_VALUE = /^(?:true|false|yes|no|on|off|\d+)$/i;

/** The settings whose value is a name of the user, masked whole whatever its length. */
const NAME_SETTINGS = new Set(['username', 'namespace']);

/**
 * What the values of private Git's credential entries look like in output (`derivedForms`):
 *
 * - a user name (`username`, `namespace`): the whole value;
 * - any other value: every whitespace-free word of it, and every piece (`PIECE_END`, without
 *   leading or trailing dashes) of at least four characters; shorter pieces of a command are its syntax. A boolean or a number is no
 *   secret.
 *
 * `withhold` is set when a value cannot be masked without hiding the messages around it (a
 * user name shorter than four characters) or the values give more than `SECRETS_LIMIT` masks: then no output of a run that gets the entries is
 * shown, only a fixed reason. Names are not included: a URL in a name is the address of the
 * repository, which messages need, and the user information in it is masked as in every URL.
 */
export function credentialSecrets(entries: readonly [string, string][]): { secrets: string[]; withhold: boolean } {
  const pieces = new Set<string>();
  let withhold = false;
  for (const [name, value] of entries) {
    const trimmed = value.trim();
    if (trimmed === '') continue;
    if (NAME_SETTINGS.has(settingName(name))) {
      if (trimmed.length < SECRET_MINIMUM) withhold = true;
      pieces.add(trimmed);
      continue;
    }
    if (PLAIN_VALUE.test(trimmed)) continue;
    for (const word of value.split(/\s+/)) {
      pieces.add(word);
      // An option's or a default's dashes (`--token`, `${TOKEN:-value}`) are not part of the value.
      for (const piece of word.split(PIECE_END)) pieces.add(piece.replace(/^-+|-+$/g, ''));
    }
  }
  const secrets = new Set<string>();
  for (const piece of pieces)
    if (piece.length >= SECRET_MINIMUM) for (const form of derivedForms(piece)) secrets.add(form);
  // A user name too short to mask on its own is masked as written anyway, for what it is worth.
  for (const [name, value] of entries)
    if (NAME_SETTINGS.has(settingName(name)) && value.trim() !== '') secrets.add(value.trim());
  if (secrets.size > SECRETS_LIMIT) return { secrets: [], withhold: true };
  return { secrets: [...secrets], withhold };
}

/**
 * The most masks private Git's values give; beyond it the output is withheld instead, which
 * keeps the masking of every chunk bounded.
 */
export const SECRETS_LIMIT = 512;

/** What replaces the output of a run whose private Git values cannot be masked reliably. */
export const WITHHELD_OUTPUT =
  '[output withheld: a private Git credential value is too short to be masked reliably in it]';

const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * A credential helper as Git should run it for Studio: the same command, run as Git runs it
 * (gitcredentials(7), "Custom helpers": `!` is a shell snippet, an absolute path runs as
 * written, any other name gets `git credential-` before it; Git appends the operation and runs
 * the text through the shell with no arguments), with what it prints filtered:
 *
 * - its own error output is discarded: it can hold what it read from its store in any form;
 * - of its standard output only `key=value` lines reach Git: Git quotes a line without `=` in
 *   its `invalid credential line` warning, which would put whatever the helper printed there in
 *   Git's own output;
 * - when it fails, Git's output gets a fixed line instead: it could not be started (exit 126 or
 *   127), or its exit status.
 *
 * Git appends ` <operation>` to the value; the wrapper's last argument is the command quoted
 * with a trailing space, so the inner shell gets exactly `<command> <operation>`, as Git would
 * have run it. An empty value (the reset) stays empty.
 */
export function quietHelper(value: string): string {
  if (value === '') return value;
  const command = value.startsWith('!')
    ? value.slice(1)
    : path.posix.isAbsolute(value)
      ? value
      : `git credential-${value}`;
  return [
    '!studio_quiet_helper() {',
    '{ sh -c "$1$2" studio-helper 2>/dev/null; echo "studio_helper_status=$?"; } |',
    'while IFS= read -r line || [ -n "$line" ]; do',
    'case "$line" in',
    'studio_helper_status=0) ;;',
    'studio_helper_status=126|studio_helper_status=127) echo "aelix-studio: the Git credential helper could not be started" >&2 ;;',
    'studio_helper_status=*) echo "aelix-studio: the Git credential helper failed with exit status ${line#studio_helper_status=}" >&2 ;;',
    `*=*) printf '%s\\n' "$line" ;;`,
    'esac',
    'done',
    `}; studio_quiet_helper ${shellQuote(command + ' ')}`,
  ].join('\n');
}

/** The entries as Git gets them for Studio: helpers run quietly (`quietHelper`). */
export function installerCredentials(entries: readonly [string, string][]): [string, string][] {
  return entries.map(([name, value]) => [name, HELPER.test(name) ? quietHelper(value) : value]);
}

/**
 * Put the variables only Git may get (private Git's credential entries, agent socket, session
 * bus and SSH command) in a `git` of the change's own, which sets them and runs the real Git
 * (`/usr/bin:/bin`, as before). Its directory goes first on the installer's `PATH`: pip finds Git
 * by name, so Git gets them, and pip, native and every build backend run without them. The
 * values are in a file of the directory (mode 0600), never in an environment or a command
 * line of anything but Git. The caller removes the directory once the installer ended.
 *
 * @returns the directory to put first on `PATH`
 */
export async function writeGitShim(directory: string, variables: Record<string, string>): Promise<string> {
  await mkdir(directory, { mode: 0o700 });
  const values = path.join(directory, 'git-environment.sh');
  await writeFile(
    values,
    Object.entries(variables)
      .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
      .join(''),
    { mode: 0o600, flag: 'wx' }
  );
  await writeFile(
    path.join(directory, 'git'),
    `#!/bin/sh\n. ${shellQuote(values)}\nPATH=/usr/bin:/bin\nexport PATH\nexec git "$@"\n`,
    { mode: 0o700, flag: 'wx' }
  );
  return directory;
}
