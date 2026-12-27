import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseRequirement } from '../../inspect/requirement.js';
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
 * Git and the installer keep a private `HOME`, so `~/.netrc`, `~/.gitconfig` as a whole, pip's
 * configuration and the user's build configuration stay out. Only the process of a credential
 * helper gets the user's `HOME`: helpers find their store through it, on macOS the login keychain
 * too (`osxkeychain`), as `gh`, GCM, `pass` and Git's own `store` and `cache` find their files.
 */
export type PrivateGitAccess = {
  sshAuthSock?: string;
  dbusSessionBusAddress?: string;
  /** `credential.*` entries in the order Git read them: name, value. */
  credentials: [string, string][];
  /** Set with `credentials`: the user's directories, for the credential helpers and nothing else. */
  helperHome?: HelperHome;
};

export type HelperHome = { HOME: string; XDG_CONFIG_HOME?: string };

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
 *
 * With `repository`, the `git+…` address of the install, an entry for another host that holds a
 * credential is left out instead of refusing the install: it takes no part in fetching that
 * repository. `leftOut` stands in for it, so that `runPrivateGit` can tell when a submodule on that
 * host needed it.
 *
 * @throws ExtensionFailure `PRIVATE_GIT_INLINE_SECRET`, `CANCELLED`
 */
export async function privateGitAccess(
  context: Pick<FlowContext, 'spawn' | 'signal' | 'user'>,
  cwd: string,
  timeoutMs: number,
  repository?: string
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
  access.helperHome = {
    HOME: user.HOME,
    ...(user.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: user.XDG_CONFIG_HOME } : {}),
  };
  const result = await runPrivateGit(
    context.spawn,
    { command: 'git', args: ['config', '--null', '--get-regexp', '^credential\\.'], env, cwd },
    { timeoutMs, signal: context.signal, tailLimit: OUTPUT_LIMIT }
  );
  if (result.cancelled) throw new ExtensionFailure('CANCELLED');
  // Exit 1 means no entry; anything else, or output that may have been cut, means none is used.
  if (result.code === 0 && result.stdout.length < OUTPUT_LIMIT) {
    const host = repository === undefined ? undefined : gitAddress(repository).host;
    access.credentials = parseCredentialEntries(result.stdout).map((entry) =>
      host !== undefined && isForAnotherHost(entry[0], host) && holdsInlineSecret(entry) ? leftOut(entry[0]) : entry
    );
  }
  refuseInlineSecrets(access.credentials);
  return access;
}

const HELPER = /^credential\.(?:.+\.)?helper$/i;
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;
// Match only credential-bearing names, so an unrelated switch cannot consume the next option.
const SECRET_NAME = '(?:[\\w-]*?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key)|credential)';
const SECRET_FIELD = new RegExp('^' + SECRET_NAME + '$', 'i');
/** A credential name and its value in one word: `password=…`, `GH_TOKEN=…`, `--token=…`. */
const SECRET_ASSIGNMENT = new RegExp('^(?:--)?' + SECRET_NAME + '=', 'i');
/** An option whose next word is a credential: `--token`, `--password`, `--api-key`, … */
const SECRET_OPTION = new RegExp('^--' + SECRET_NAME + '$', 'i');
/** A personal access token, unless the value is a path to one. `--key` and `--auth` mostly name an entry or a mode. */
const PAT_OPTION = /^--pat$/i;
const PAT_ASSIGNMENT = /^--pat=/i;
const DEFAULT_VALUE = /\$\{(\w+):?[-=]([^}]+)\}/g;
/** The inside of `${NAME:-default}` (or `-`, `=`, `:=`). */
const PARAMETER_DEFAULT = /^(\w+):?[-=]([\s\S]+)$/;
/** Only printf conversions and escapes (`%s\n`): printf takes the value from an argument, checked on its own. */
const PLACEHOLDER = /^(?:%%|%[-+ #0]*\d*(?:\.\d*)?[a-z]|\\[a-z\\])+$/i;
const CONVERSION = /%[-+ #0]*\d*(?:\.\d*)?[a-z]/iy;
/** The start of a credential protocol line up to its value: `password=`. */
const SECRET_LINE = new RegExp('^[\\t ]*' + SECRET_NAME + '=$', 'i');
const DOCUMENT_FIELD = /^\t*([\w-]+)=(.+)$/;
const ASSIGNED = /^[A-Za-z_]\w*=/;
/** Words that run the next one as the command: `command printf …`. */
const COMMAND_PREFIXES = new Set(['command', 'builtin', 'exec']);
/** How deep command substitutions are read; deeper ones are taken as opaque lookups. */
const NESTING_LIMIT = 16;

/** A word of a helper command as `sh` splits it, enough to tell a literal from a lookup. */
type ShellWord = {
  /** Its literal text, with quotes and escapes removed; a substitution adds nothing. */
  text: string;
  /** The places in `text` where a substitution outside single quotes stood (`$TOKEN`, `"$(pass …)"`, a backquote). */
  expansions: number[];
};

/** The body lines of a here-document, and whether its delimiter was quoted (then nothing in it expands). */
type HereDocument = { lines: string[]; quoted: boolean };

/**
 * Commands, here-document bodies, and the inside of every `${…}`, none of them in a comment.
 * `lookups` are the commands whose output goes into another command: inside a substitution, or
 * before a pipe. `commands` are the others, whose output Git reads itself.
 */
type ShellText = {
  commands: ShellWord[][];
  lookups: ShellWord[][];
  documents: HereDocument[];
  parameters: string[];
};

/** Index of `quote` from `at`, or the end. */
function quoteEnd(source: string, at: number, quote: string): number {
  const end = source.indexOf(quote, at);
  return end < 0 ? source.length : end;
}

function backquoteEnd(source: string, at: number): number {
  let index = at;
  while (index < source.length && source[index] !== '`') index += source[index] === '\\' ? 2 : 1;
  return Math.min(index, source.length);
}

function doubleQuoteEnd(source: string, at: number): number {
  let index = at;
  while (index < source.length && source[index] !== '"') {
    if (source[index] === '\\') index += 2;
    else if (source.startsWith('$(', index)) index = parenthesisEnd(source, index + 2) + 1;
    else if (source[index] === '`') index = backquoteEnd(source, index + 1) + 1;
    else index += 1;
  }
  return Math.min(index, source.length);
}

/** Index of the `)` that closes a `$(` whose inside starts at `at`, or the end. */
function parenthesisEnd(source: string, at: number): number {
  let depth = 1;
  let index = at;
  while (index < source.length) {
    const character = source[index];
    if (character === '\\') index += 2;
    else if (character === "'") index = quoteEnd(source, index + 1, "'") + 1;
    else if (character === '"') index = doubleQuoteEnd(source, index + 1) + 1;
    else if (character === '`') index = backquoteEnd(source, index + 1) + 1;
    else {
      if (character === '(') depth += 1;
      else if (character === ')' && --depth === 0) return index;
      index += 1;
    }
  }
  return source.length;
}

/**
 * Read a helper command the way `sh` does, as far as telling literals from lookups needs:
 * simple commands of words (quotes, escapes, comments), the inside of command substitutions
 * as commands of their own, and the bodies of here-documents. It never throws: text it
 * cannot close (a quote without its end, say) runs to the end of the command.
 */
function readShell(
  source: string,
  into: ShellText = { commands: [], lookups: [], documents: [], parameters: [] },
  depth = 0
): ShellText {
  let command: ShellWord[] = [];
  /** The commands so far of a pipeline that has not ended: a pipe after them makes them lookups. */
  let pipeline: ShellWord[][] = [];
  let word: ShellWord | undefined;
  const pending: { delimiter: string; quoted: boolean; strip: boolean }[] = [];
  const current = (): ShellWord => (word ??= { text: '', expansions: [] });
  const endWord = (): void => {
    if (word) command.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (command.length > 0) pipeline.push(command);
    command = [];
  };
  const endPipeline = (intoPipe = false): void => {
    endCommand();
    (depth > 0 || intoPipe ? into.lookups : into.commands).push(...pipeline);
    pipeline = [];
  };
  /** A substitution at `at` (`$…` or a backquote) in `target`. Returns the index after it. */
  const substitution = (at: number, target: ShellWord): number => {
    const next = source[at + 1];
    let end: number;
    let inside: string | undefined;
    if (source[at] === '`') {
      const close = backquoteEnd(source, at + 1);
      inside = source.slice(at + 1, close);
      end = close + 1;
    } else if (next === "'") {
      // `$'…'` is quoting with escapes: literal text, not a lookup.
      const close = quoteEnd(source, at + 2, "'");
      target.text += source.slice(at + 2, close);
      return close + 1;
    } else if (next === '(') {
      const close = parenthesisEnd(source, at + 2);
      inside = source.slice(at + 2, close);
      end = close + 1;
    } else if (next === '{') {
      const close = quoteEnd(source, at + 2, '}');
      into.parameters.push(source.slice(at + 2, close));
      end = close + 1;
    } else if (next !== undefined && /[\w@*#?$!-]/.test(next)) {
      end = at + 2;
      if (/[A-Za-z_]/.test(next)) while (end < source.length && /\w/.test(source[end])) end += 1;
    } else {
      target.text += '$';
      return at + 1;
    }
    target.expansions.push(target.text.length);
    if (inside !== undefined && depth < NESTING_LIMIT) readShell(inside, into, depth + 1);
    return end;
  };
  const doubleQuoted = (start: number, target: ShellWord): number => {
    let at = start;
    while (at < source.length && source[at] !== '"') {
      const character = source[at];
      if (character === '\\') {
        const next = source[at + 1] ?? '';
        if (next !== '\n') target.text += '$`"\\'.includes(next) ? next : character + next;
        at += 2;
      } else if (character === '$' || character === '`') at = substitution(at, target);
      else {
        target.text += character;
        at += 1;
      }
    }
    return at + 1;
  };
  /** A here-document operator ends at `at`: note its delimiter. Returns the index after it. */
  const hereDocument = (start: number): number => {
    let at = start;
    const strip = source[at] === '-';
    if (strip) at += 1;
    while (source[at] === ' ' || source[at] === '\t') at += 1;
    let delimiter = '';
    let quoted = false;
    while (at < source.length && !/[\s;&|()<>]/.test(source[at])) {
      const character = source[at];
      if (character === "'" || character === '"') {
        const close = quoteEnd(source, at + 1, character);
        delimiter += source.slice(at + 1, close);
        quoted = true;
        at = close + 1;
      } else if (character === '\\') {
        delimiter += source[at + 1] ?? '';
        quoted = true;
        at += 2;
      } else {
        delimiter += character;
        at += 1;
      }
    }
    pending.push({ delimiter, quoted, strip });
    return at;
  };
  /** The bodies of the here-documents noted on the line that ended before `start`. */
  const documents = (start: number): number => {
    let at = start;
    for (const { delimiter, quoted, strip } of pending.splice(0)) {
      const lines: string[] = [];
      while (at < source.length) {
        const end = quoteEnd(source, at, '\n');
        const line = source.slice(at, end);
        at = end + 1;
        if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) break;
        lines.push(line);
      }
      into.documents.push({ lines, quoted });
    }
    return at;
  };
  let at = 0;
  while (at < source.length) {
    const character = source[at];
    if (character === ' ' || character === '\t') {
      endWord();
      at += 1;
    } else if (character === '\n') {
      endPipeline();
      at = documents(at + 1);
    } else if (character === '#' && word === undefined) at = quoteEnd(source, at, '\n');
    else if (source.startsWith('<<<', at)) {
      // A here-string: its word follows as an ordinary word.
      endCommand();
      at += 3;
    } else if (source.startsWith('<<', at)) {
      endWord();
      at = hereDocument(at + 2);
    } else if ('<>'.includes(character) || ('&|'.includes(character) && '<>'.includes(source[at - 1] ?? ' '))) {
      // A redirection (`2>&1`, `>|`): what follows is no word of the command, and its pipeline goes on.
      endCommand();
      at += 1;
    } else if (character === '|' && source[at + 1] !== '|') {
      endPipeline(true);
      at += 1;
    } else if (';&|()'.includes(character) || ((character === '{' || character === '}') && word === undefined)) {
      endPipeline();
      at += character === '|' ? 2 : 1;
    } else if (character === "'") {
      const close = quoteEnd(source, at + 1, "'");
      current().text += source.slice(at + 1, close);
      at = close + 1;
    } else if (character === '"') at = doubleQuoted(at + 1, current());
    else if (character === '\\') {
      if (source[at + 1] !== '\n') current().text += source[at + 1] ?? '';
      at += 2;
    } else if (character === '$' || character === '`') at = substitution(at, current());
    else {
      current().text += character;
      at += 1;
    }
  }
  endPipeline();
  return into;
}

/** For each conversion of a printf format, whether it prints the value of a credential field (`password=%s`). */
function secretConversions(format: string): boolean[] {
  const secret: boolean[] = [];
  let line = '';
  for (let at = 0; at < format.length; at += 1) {
    const character = format[at];
    if (character === '\n' || (character === '\\' && format[at + 1] === 'n')) {
      if (character === '\\') at += 1;
      line = '';
    } else if (character === '\\' || (character === '%' && format[at + 1] === '%')) {
      line += format[at + 1] ?? '';
      at += 1;
    } else if (character === '%') {
      CONVERSION.lastIndex = at;
      const conversion = CONVERSION.exec(format);
      if (!conversion) return [];
      secret.push(SECRET_LINE.test(line));
      at += conversion[0].length - 1;
    } else line += character;
  }
  return secret;
}

/** Whether `word` holds a literal value from `from` on: text there, no substitution where it starts, no printf placeholder. */
function literalFrom(word: ShellWord, from: number): boolean {
  const value = word.text.slice(from);
  return value !== '' && !word.expansions.includes(from) && !PLACEHOLDER.test(value);
}

const pathLike = (text: string): boolean => /^(?:[/~]|\.\.?\/)/.test(text);

/**
 * Whether a simple command gives a credential name a literal value: `password=hunter22`,
 * `--token=…`, `--token …`, and `--pat` with a value that is not a path. Words are as `sh` reads
 * them, so `"pass""word=…"`, `p\assword=…` and `password=$'…'` are the same assignment, and text
 * in a comment is no word at all.
 *
 * In a `lookup` an option says what to look up, so only assignments count: `github.com` in
 * `$(lpass show --password github.com)` is an entry's name, not a password.
 */
function assignsLiteralSecret(words: ShellWord[], lookup: boolean): boolean {
  return words.some((word, index) => {
    if (lookup && word.text.startsWith('--')) return false;
    const assignment = SECRET_ASSIGNMENT.exec(word.text);
    if (assignment) return literalFrom(word, assignment[0].length);
    const pat = PAT_ASSIGNMENT.exec(word.text);
    if (pat) return literalFrom(word, pat[0].length) && !pathLike(word.text.slice(pat[0].length));
    const next = words[index + 1];
    if (!next || word.expansions.length > 0) return false;
    if (SECRET_OPTION.test(word.text)) return literalFrom(next, 0);
    return PAT_OPTION.test(word.text) && literalFrom(next, 0) && !pathLike(next.text);
  });
}

/**
 * Whether a simple command is a printf whose argument for a credential field is a literal:
 * `printf 'password=%s\n' hunter22`, also as `command printf` or `/usr/bin/printf`. printf uses
 * its format again for further arguments.
 */
function printsLiteralSecret(words: ShellWord[]): boolean {
  let start = 0;
  // Assignments, then `command`, `builtin` or `exec` and their options, come before the command.
  while (
    start < words.length &&
    (ASSIGNED.test(words[start].text) ||
      COMMAND_PREFIXES.has(words[start].text) ||
      (start > 0 && COMMAND_PREFIXES.has(words[start - 1].text) && words[start].text.startsWith('-')))
  )
    start += 1;
  const program = words[start];
  if (!program || program.expansions.length > 0 || path.posix.basename(program.text) !== 'printf') return false;
  let rest = words.slice(start + 1);
  if (rest[0]?.text === '--' && rest[0].expansions.length === 0) rest = rest.slice(1);
  const [format, ...values] = rest;
  // `printf -v name` writes to a variable; a format that expands cannot be read here.
  if (!format || format.expansions.length > 0 || format.text.startsWith('-')) return false;
  const secret = secretConversions(format.text);
  return secret.length > 0 && values.some((value, index) => secret[index % secret.length] && literalFrom(value, 0));
}

/** A literal default for a credential name: `${TOKEN:-hunter22}`, not `${TOKEN_FILE:-/run/t}` or `${TOKEN:-$OTHER}`. */
const literalDefault = (name: string, fallback: string): boolean => SECRET_FIELD.test(name) && !/^[$`]/.test(fallback);

/**
 * Whether a helper command holds a credential as literal text, read the way `sh` reads it: a
 * credential name with a literal value (`password=`, `token=`, `--token`, and similar names; see
 * `assignsLiteralSecret`), a literal default (`${TOKEN:-…}`), a printf argument for a credential
 * field, a password in an address, or a credential field in a here-document. A lookup (`$TOKEN`,
 * `"$(pass …)"`, a backquote) is no literal, nor is a printf placeholder (`password=%s`), nor
 * anything in a comment. A secret the command computes (`P=…; echo "password=$P"`,
 * `$(echo …)`, a positional argument) is not found; it never reaches output either, which
 * private Git withholds.
 */
function hasInlineSecret(command: string): boolean {
  const { commands, lookups, documents, parameters } = readShell(command.startsWith('!') ? command.slice(1) : command);
  for (const parameter of parameters) {
    const found = PARAMETER_DEFAULT.exec(parameter);
    if (found && literalDefault(found[1], found[2])) return true;
  }
  for (const [words, lookup] of [
    ...commands.map((words) => [words, false] as const),
    ...lookups.map((words) => [words, true] as const),
  ])
    if (
      words.some((word) => URL_PASSWORD.test(word.text)) ||
      assignsLiteralSecret(words, lookup) ||
      printsLiteralSecret(words)
    )
      return true;
  // In a here-document whitespace and quotes after '=' are field data. With a quoted
  // delimiter even a leading '$' is a literal, not a lookup in a credential store.
  for (const { lines, quoted } of documents)
    for (const line of lines) {
      if (URL_PASSWORD.test(line)) return true;
      if (!quoted)
        for (const [, name, fallback] of line.matchAll(DEFAULT_VALUE)) if (literalDefault(name, fallback)) return true;
      const field = DOCUMENT_FIELD.exec(line);
      if (field && SECRET_FIELD.test(field[1]) && !PLACEHOLDER.test(field[2]) && (quoted || !/^[$`]/.test(field[2])))
        return true;
    }
  return false;
}

/** Whether a `credential.*` entry holds a credential itself: in its URL, as a field's value or in a helper command. */
function holdsInlineSecret([name, value]: readonly [string, string]): boolean {
  const field = name.slice(name.lastIndexOf('.') + 1);
  return (
    URL_PASSWORD.test(name) ||
    (value !== '' && SECRET_FIELD.test(field)) ||
    (HELPER.test(name) ? hasInlineSecret(value) : URL_PASSWORD.test(value))
  );
}

/** Refuse settings with an inline credential before any helper or installer runs. */
function refuseInlineSecrets(entries: readonly [string, string][]): void {
  if (entries.some(holdsInlineSecret)) throw new ExtensionFailure('PRIVATE_GIT_INLINE_SECRET');
}

/** The `<url>` of `credential.<url>.<key>`, where Studio can read it. */
const entryUrl = (name: string): URL | null => URL.parse(name.slice('credential.'.length, name.lastIndexOf('.')));

/** What the helpers of a private Git run leave in its `HOME`, for `runPrivateGit`: Git asked for an entry Studio left out. */
const LEFT_OUT_ASKED = '.studio-left-out';
/** A helper is running: the name ends in the process id of its shell, which removes the file when it is done. */
const HELPER_RUNNING = '.studio-helper-';

/** Answers Git nothing, and notes that Git asked. */
const LEFT_OUT_HELPER = `!f() { test "$1" = get && true > "$HOME/${LEFT_OUT_ASKED}"; }; f`;

/** What stands in for an entry that was left out: a helper for the same address, without what the entry held. */
function leftOut(name: string): [string, string] {
  const url = entryUrl(name);
  return [`credential.${url?.protocol}//${url?.host}.helper`, LEFT_OUT_HELPER];
}

/**
 * Whether `credential.<url>.<key>` is certainly for another host than `host`, by Git's rule that
 * `*` stands for one label. An entry without a URL, or with one Studio cannot read, may apply.
 */
function isForAnotherHost(name: string, host: string): boolean {
  const pattern = entryUrl(name)?.hostname.toLowerCase();
  if (!pattern) return false;
  const [labels, own] = [pattern.split('.'), host.split('.')];
  return labels.length !== own.length || labels.some((label, index) => label !== '*' && label !== own[index]);
}

/** Git's own storing helpers, by the name a setting gives them, and the option that says where each one writes. */
const BUILT_IN_STORES = new Map([
  ['store', '--file'],
  ['cache', '--socket'],
]);

/**
 * Whether a helper is Git's own `store` or `cache` writing into Studio's run: named so
 * (`store`, `cache --timeout=900`) or by the absolute path of `git-credential-store` or
 * `git-credential-cache`, with a file or socket in the run's working directory: a relative path,
 * or one Studio cannot read. An absolute path, `~`, `$HOME` and the default places are outside it,
 * since the helper has the user's HOME (`usersHome`). Without that, only an absolute path is.
 */
function storesInRun(value: string, usersHome: boolean): boolean {
  if (value.startsWith('!')) return false;
  const words = readShell(usersHome ? value.replace(/\$(?:HOME\b|\{HOME\})/g, '~') : value).commands[0] ?? [];
  const program = words[0]?.text ?? '';
  const name = path.posix.isAbsolute(value)
    ? /^git-credential-(store|cache)$/.exec(path.posix.basename(program))?.[1]
    : program;
  const option = name === undefined ? undefined : BUILT_IN_STORES.get(name);
  if (option === undefined || words[0].expansions.length > 0) return false;
  let target: ShellWord | undefined;
  for (const [index, word] of words.entries()) {
    if (word.text === option) target = words[index + 1];
    else if (word.text.startsWith(option + '='))
      target = { text: word.text.slice(option.length + 1), expansions: word.expansions };
  }
  if (!target) return !usersHome;
  return target.expansions.length > 0 || !(target.text.startsWith('/') || (usersHome && target.text.startsWith('~')));
}

const shellQuote = (text: string): string => "'" + text.replaceAll("'", "'\\''") + "'";

/**
 * Git appends the operation to this command. Redirect once in that shell; stdout and status
 * belong to the helper, which gets `get`, `store` and `erase` exactly as Git sends them.
 *
 * The one exception is `store` for Git's own `store` and `cache` helpers when they would write
 * into this run (`storesInRun`): a plaintext file or a cache daemon's socket in Studio's staging
 * area. Git gives a helper no stdout for `store` and ignores its status, so Git sees no difference.
 * Every other helper (a keychain, GCM, `store`, `cache --socket /…`, a `!` command) stores what Git
 * approves, such as a token a helper refreshed during `get`.
 *
 * The helper alone gets the user's `HOME`; Git, which started this shell, keeps the private one.
 * While it runs, a file in the private one says so, for the time limit in `runPrivateGit`.
 */
function quietHelper(value: string, home?: HelperHome): string {
  if (!value || value === LEFT_OUT_HELPER) return value;
  const command = value.startsWith('!')
    ? value.slice(1)
    : path.posix.isAbsolute(value)
      ? value
      : `git credential-${value}`;
  // Git appends the operation, then uses the complete command as sh -c's $0, with no $@.
  const prefix = shellQuote(command + ' ');
  const skipStore = storesInRun(value, home !== undefined) ? 'test "$2" = store && exit 0; ' : '';
  const config = home?.XDG_CONFIG_HOME;
  const usersHome = home
    ? `HOME=${shellQuote(home.HOME)}; ${config ? `XDG_CONFIG_HOME=${shellQuote(config)}` : 'unset XDG_CONFIG_HOME'}; `
    : '';
  // `true`, not `:`: a redirection that fails ends the shell when the command is a special builtin.
  return (
    `!f() { ${skipStore}m="$HOME/${HELPER_RUNNING}$$"; { true > "$m"; (${usersHome}exec /bin/sh -c "$1$2" "$1$2"); ` +
    `s=$?; rm -f "$m"; } 2>/dev/null; return $s; }; f ${prefix}`
  );
}

/**
 * The validated settings in Git order, helpers wrapped: the user's `HOME` for them alone, stderr
 * discarded, and `store` not passed to Git's own `store` or `cache` where they would write into
 * the run. For Studio's network Git environment.
 */
export function gitCredentialEntries(entries: readonly [string, string][], home?: HelperHome): [string, string][] {
  refuseInlineSecrets(entries);
  return entries.map(([name, value]) => [name, HELPER.test(name) ? quietHelper(value, home) : value]);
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

/**
 * How long one call of a credential helper may take: time to answer a keychain's question. Git
 * waits for its helpers without a limit, also for `store`, whose answer it does not use.
 */
export const HELPER_TIMEOUT_MS = 60_000;

/** The helpers of a run that are running now, by the file each keeps in the run's `HOME`. */
function runningHelpers(home: string): string[] {
  const alive = (pid: number): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  try {
    return readdirSync(home).filter(
      (name) => name.startsWith(HELPER_RUNNING) && alive(Number(name.slice(HELPER_RUNNING.length)))
    );
  } catch {
    return [];
  }
}

/**
 * Run private Git with a bounded, process-local diagnostic tail. Only stdout is available for protocol parsing.
 *
 * `helpers` is for a run whose Git asks credential helpers: its private `HOME`. A helper that does
 * not finish in time ends the run, with everything Git started, as `helperTimeout`.
 *
 * @throws ExtensionFailure `PRIVATE_GIT_INLINE_SECRET` when the sign-in failed at a host whose entry
 * was left out for the secret it holds
 */
export async function runPrivateGit(
  spawn: Spawn,
  spec: SpawnSpec,
  options: Pick<RunOptions, 'timeoutMs' | 'signal' | 'tailLimit' | 'input'>,
  helpers?: { home: string; timeoutMs?: number }
): Promise<PrivateGitResult> {
  const stuck = new AbortController();
  const since = new Map<string, number>();
  const limit = helpers?.timeoutMs ?? HELPER_TIMEOUT_MS;
  const watch = helpers
    ? setInterval(
        () => {
          for (const name of runningHelpers(helpers.home)) {
            const begun = since.get(name) ?? performance.now();
            since.set(name, begun);
            if (performance.now() - begun >= limit) stuck.abort();
          }
        },
        Math.min(500, limit)
      )
    : undefined;
  let result: RunResult;
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, stuck.signal]) : stuck.signal;
    result = await runToExit(spawn, spec, { ...options, signal });
  } catch {
    // A process adapter's exception can include argv, the environment, or output.
    throw new ExtensionFailure('GIT_FETCH_FAILED', [], undefined, 'withheld');
  } finally {
    clearInterval(watch);
  }
  // Stopped by the limit, not by the user. A Git that finished all the same has its answer.
  if (stuck.signal.aborted && !options.signal?.aborted)
    return {
      ...result,
      output: '',
      cancelled: false,
      ...(result.code === 0 ? {} : { gitDiagnostic: 'helperTimeout' }),
    };
  if (result.code === 0 || result.timedOut || result.cancelled) return { ...result, output: '' };
  const gitDiagnostic = classifyGitFailure(result.output);
  if (gitDiagnostic === 'authentication' && helpers && existsSync(path.join(helpers.home, LEFT_OUT_ASKED)))
    throw new ExtensionFailure('PRIVATE_GIT_INLINE_SECRET');
  return { ...result, output: '', gitDiagnostic };
}

/**
 * The requirements a project declares for pip without build code: `[project].dependencies`
 * (PEP 621) and `[build-system].requires` (PEP 518) of its `pyproject.toml`. Undefined where
 * they cannot be known that way.
 */
export type BuildDeclarations = {
  /**
   * Unknown when `[project].dynamic` lists `dependencies` (the build backend computes them), when
   * there is no `[project]` table (a `setup.py` project) or no readable `pyproject.toml`.
   */
  dependencies?: string[];
  /** Empty without a `[build-system]` table (pip's default backend); unknown when unreadable. */
  build?: string[];
};

/** A `git+` direct reference among those requirements. Its address goes to the probe only, never into a reply. */
export type GitDependency = {
  /** The requirement's canonical name. */
  name: string;
  /** The `git+…` address as the requirement gives it. */
  url: string;
  declaredIn: 'dependencies' | 'build-system';
  /**
   * How Git reaches it: `ssh` for `git+ssh://…` and the `git+user@host:path` form pip reads as
   * SSH, `https`, or `other` (`git://`, `file:`, plain `http://`).
   */
  transport: 'ssh' | 'https' | 'other';
  /** It names the host of the repository being installed. */
  sameHost: boolean;
  /** Its address carries a password of its own, so Git asks no credential helper for it. */
  ownPassword: boolean;
};

export type GitDependencyScan = {
  dependencies: GitDependency[];
  /** Declarations Studio could not read without running build code: nothing is known of them. */
  unread: GitDependency['declaredIn'][];
};

/** The transport and host (lowercase) of a `git+` address as pip hands it to Git. */
function gitAddress(url: string): Pick<GitDependency, 'transport' | 'ownPassword'> & { host: string } {
  const target = url.slice('git+'.length);
  if (!target.includes('://')) {
    // pip takes `git+user@host:path` for an SSH address; `file:/…` and other schemes without
    // `//` are not that form.
    const host = /^(?:file|https?|ssh|git):/i.test(target) ? undefined : /^(?:[^@/]*@)?([^:/]+):/.exec(target)?.[1];
    return { transport: host ? 'ssh' : 'other', host: host?.toLowerCase() ?? '', ownPassword: false };
  }
  const parsed = URL.parse(target);
  const transport = parsed?.protocol === 'ssh:' ? 'ssh' : parsed?.protocol === 'https:' ? 'https' : 'other';
  return {
    transport,
    host: parsed?.hostname.toLowerCase() ?? '',
    ownPassword: transport === 'https' && Boolean(parsed?.password),
  };
}

/**
 * The `git+` direct references (`name @ git+…`) among a project's static requirements, each
 * placed against `repository`, the `git+…` source being installed. Requirements Studio's parser
 * cannot read are left to pip, which refuses them itself.
 */
export function scanGitDependencies(declarations: BuildDeclarations, repository: string): GitDependencyScan {
  const root = gitAddress(repository).host;
  const scan: GitDependencyScan = { dependencies: [], unread: [] };
  const declared: [GitDependency['declaredIn'], string[] | undefined][] = [
    ['dependencies', declarations.dependencies],
    ['build-system', declarations.build],
  ];
  for (const [declaredIn, texts] of declared) {
    if (texts === undefined) {
      scan.unread.push(declaredIn);
      continue;
    }
    for (const text of texts) {
      const requirement = parseRequirement(text);
      if (requirement?.url === undefined || !/^git\+/i.test(requirement.url)) continue;
      const { host, ...address } = gitAddress(requirement.url);
      scan.dependencies.push({
        name: requirement.name,
        url: requirement.url,
        declaredIn,
        ...address,
        sameHost: host !== '' && host === root,
      });
    }
  }
  return scan;
}

/** How long the credential-less probe of one dependency may take. */
export const PUBLIC_PROBE_TIMEOUT_MS = 15_000;

/** Whether a Git repository can be read with no credential at all. */
export type PublicGitCheck = (url: string) => Promise<boolean>;

/** The repository a `git+https://…` address names, without pip's `@revision` and fragment. */
function probedRepository(url: string): string | undefined {
  const repository = URL.parse(url.slice('git+'.length));
  if (repository?.protocol !== 'https:') return undefined;
  repository.hash = '';
  const at = repository.pathname.lastIndexOf('@');
  if (at >= 0) repository.pathname = repository.pathname.slice(0, at);
  return repository.href;
}

/**
 * The check `decidePrivateGitDependencies` asks: `git -c protocol.version=2 ls-remote <repository>
 * HEAD` in the installer's own environment, which has no credential helper, no askpass and no
 * prompt (`GIT_TERMINAL_PROMPT=0`) and goes through the user's proxy under Studio's transport
 * policy, as a public Git install does. The output is discarded. Only exit code 0 within
 * `timeoutMs` says public; any failure, a timeout included, says not.
 *
 * @throws ExtensionFailure `CANCELLED`
 */
export function publicGitCheck(
  context: Pick<FlowContext, 'spawn' | 'signal'>,
  installer: { env: Record<string, string>; cwd: string },
  timeoutMs = PUBLIC_PROBE_TIMEOUT_MS
): PublicGitCheck {
  return async (url) => {
    const repository = probedRepository(url);
    if (repository === undefined) return false;
    if (context.signal?.aborted) throw new ExtensionFailure('CANCELLED');
    const listed = await runToExit(
      context.spawn,
      {
        command: 'git',
        args: ['-c', 'protocol.version=2', 'ls-remote', repository, 'HEAD'],
        env: installer.env,
        cwd: installer.cwd,
      },
      { timeoutMs, signal: context.signal, tailLimit: 1024 }
    ).catch((): undefined => undefined);
    if (listed?.cancelled) throw new ExtensionFailure('CANCELLED');
    return listed?.code === 0 && !listed.timedOut;
  };
}

/**
 * What a private Git install does about the Git dependencies of the project it builds. This is
 * the one place that decides it. The owner's decision for the first Beta (2026-12-27, Studio
 * #173): the installer never gets the user's Git access, and an extension that needs it for a
 * dependency is found before the install, explained and refused. Studio fetches the repository
 * itself and the installer builds a local copy.
 *
 * A dependency counts when fetching it needs the user's Git access:
 * - over SSH, on any host: the installer's SSH has no key, agent or user configuration, and Git
 *   hosts authenticate every SSH connection;
 * - over HTTPS to the host of the repository being installed, unless its address carries its own
 *   password or `isPublic` lists it without any credential. That probe runs once for each such
 *   dependency and contacts only that host, which the install has already contacted; any failure
 *   or a timeout leaves the dependency counted. A public fork on the same host installs as in 1b.
 * HTTPS to another host, `git://`, `file:` and plain HTTP (refused by Studio's Git policy) do not
 * count and are not probed.
 *
 * What cannot be read without running build code (`scan.unread`), a dependency's own dependencies
 * and those hosts are not known here: the install goes on, and one that needs the user's access
 * stops the installer, which `dependencyNeedingGitAccess` recognizes. With online installs off
 * (Studio's offline mode) no install gets here, so nothing is probed.
 *
 * @throws ExtensionFailure `PRIVATE_GIT_DEPENDENCY`, with the name of each such dependency and where
 * it is declared, never its address, in `detail`; `CANCELLED` from a probe
 */
export async function decidePrivateGitDependencies(scan: GitDependencyScan, isPublic: PublicGitCheck): Promise<void> {
  const needsAccess: GitDependency[] = [];
  for (const dependency of scan.dependencies) {
    const { transport, sameHost, ownPassword, url } = dependency;
    if (
      transport === 'ssh' ||
      // oxlint-disable-next-line no-await-in-loop -- one probe at a time, in the order declared
      (transport === 'https' && sameHost && !ownPassword && !(await isPublic(url)))
    )
      needsAccess.push(dependency);
  }
  if (needsAccess.length === 0) return;
  throw new ExtensionFailure(
    'PRIVATE_GIT_DEPENDENCY',
    // The screen shows these as they are: names of the project's own file, nothing to translate.
    needsAccess.map(
      ({ name, declaredIn }) =>
        `${name} (${declaredIn === 'dependencies' ? '[project] dependencies' : '[build-system] requires'})`
    )
  );
}

const ERROR_LINE = /^\s*error: /i;
/**
 * pip's closing line for a requirement it could not prepare: the requirement's name, or the `git+…`
 * address of the repository being installed, which has no name there; then the step that failed.
 */
const FAILED_REQUIREMENT = /^\s*ERROR: Failed to build '([^']+)' when (.+)$/;
/** The steps pip runs another pip for, whose own closing line stands above this one. */
const NESTED_STEP = /^installing (?:build|backend) dependencies\b/;
/** Git's words for a repository that asks for a sign-in, and for a submodule over SSH, which always does. */
const SIGN_IN_NEEDED = /^\s*fatal: (?:could not read (?:Username|Password) for |transport 'ssh' not allowed)/m;

/**
 * The dependency an installer stopped at because its repository needs the user's Git access, by
 * the name the requirement gives it: what `decidePrivateGitDependencies` cannot know before the
 * installer runs (a name install's dependencies, a dependency's own, those the build computes,
 * other hosts). As there, SSH counts whatever Git said, since the installer's SSH has no key.
 *
 * Only the error that ended the run counts, so the lines are read from the end: a build can print
 * a line like pip's before it fails for a reason of its own.
 *
 * Undefined for the repository being installed itself, and for every other failure: a repository
 * that is not there, the network, a build error. The words of pip and Git are no interface, and
 * Git's can be translated: where they differ, the change ends as `INSTALLER_FAILED` with the same
 * output. That no credential reaches the installer does not depend on them.
 */
export function dependencyNeedingGitAccess(output: string): string | undefined {
  for (const line of output
    .split(/\r?\n/)
    .filter((text) => ERROR_LINE.test(text))
    .toReversed()) {
    const [, name, step] = FAILED_REQUIREMENT.exec(line) ?? [];
    if (step === undefined) return undefined;
    if (NESTED_STEP.test(step)) continue;
    if (!step.startsWith('git ') || /^git\+/i.test(name)) return undefined;
    return /\bssh:\/\//i.test(step) || SIGN_IN_NEEDED.test(output) ? name : undefined;
  }
  return undefined;
}
