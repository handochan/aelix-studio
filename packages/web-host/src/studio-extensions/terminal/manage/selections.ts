import { randomBytes } from 'node:crypto';
import { runToExit, type RunOptions, type RunResult, type Spawn } from '../../process.js';
import { ExtensionFailure, type TerminalSelection, type TerminalSelectionSave } from '../../types.js';
import { opaqueId } from '../list.js';

/** Native's arguments for a selection conversation: RPC mode, no session file, no model access. */
export const SELECTION_ARGUMENTS = ['--offline', '--mode', 'rpc', '--no-session'];

type Reply = { id?: unknown; success?: unknown; data?: unknown; error?: unknown };
type Row = {
  key?: unknown;
  label?: unknown;
  role?: unknown;
  identities?: unknown;
  saved?: unknown;
  inForce?: unknown;
  refusal?: unknown;
  problem?: unknown;
};

/** The `command` of native's answers to control-v1 requests (aelix-ai v0.1.1 `rpc_mode`). */
const CONTROL = 'aelix_control';

const request = (id: string, method: string, params: Record<string, unknown>): string =>
  JSON.stringify({ id, type: 'aelix_control', method, params }) + '\n';

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The key a reply carries for a native selection key. Native's keys can hold the extension's
 * path (`installed:/Users/…/site-packages/x`), so replies get a keyed hash of it instead, which
 * `terminal_set_enabled` sends back and the helper matches against a fresh list.
 */
export const selectionKey = (native: string): string => opaqueId(`selection:${native}`);

/** A row as read, with native's own key, which never leaves the helper. */
export type NativeSelection = TerminalSelection & { native: string };

/** The rows of a `selections/list` answer that stand for extensions (not native's info rows). */
export function selectionRows(data: unknown): NativeSelection[] | undefined {
  if (!isObject(data)) return undefined;
  const items = data.items;
  if (!Array.isArray(items)) return undefined;
  const rows: NativeSelection[] = [];
  for (const item of items as Row[]) {
    if (!isObject(item) || item.role !== 'item') continue;
    if (typeof item.key !== 'string' || typeof item.label !== 'string') continue;
    rows.push({
      native: item.key,
      key: selectionKey(item.key),
      label: item.label,
      identities: Array.isArray(item.identities)
        ? item.identities.filter((name): name is string => typeof name === 'string')
        : [],
      on: item.saved === true,
      inForce: item.inForce === true,
      refusal: text(item.refusal),
      problem: text(item.problem),
    });
  }
  return rows;
}

/** What native answered to `selections/set`: how many files it wrote and the mismatches it saw. */
function saveAnswer(data: unknown): Omit<TerminalSelectionSave, 'confirmed'> {
  const count = (field: string): number => (isObject(data) && Array.isArray(data[field]) ? data[field].length : 0);
  const mismatches =
    isObject(data) && Array.isArray(data.mismatches)
      ? data.mismatches.filter((entry): entry is string => typeof entry === 'string')
      : [];
  return { answered: true, written: count('written'), changed: count('changed'), mismatches };
}

export type SelectionRun = {
  spawn: Spawn;
  command: string;
  /** What starts the CLI (the interpreter's arguments); the RPC arguments follow. */
  args: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  /** How the run ends, with the change or by itself. */
  ending?: Pick<RunOptions, 'signal' | 'closeMs' | 'endGroup'>;
  /** Masks for the output tail: see `RunOptions.mask`. */
  mask?: (text: string) => string;
};

/**
 * How a selection conversation ended. `selections` is the last list read (after the change,
 * for one). `save` is what native answered to the change, kept even when the list after it
 * never came. `failure` is set when the conversation did not end as asked.
 */
export type SelectionOutcome = {
  selections?: NativeSelection[];
  save?: TerminalSelectionSave;
  failure?: ExtensionFailure;
  result: RunResult;
};

/**
 * Talk to the user's `aelix --mode rpc` over control-v1 (aelix-ai #624, ADR-0305): read the
 * extension selection and, with `change`, turn one row off or on in the global scope and read
 * it again. `change.key` is a reply's key (`selectionKey`), matched against this list. Native
 * writes `extensions` in its global `settings.json` with its own writer; the extension kind
 * applies at the next launch, which is every terminal run.
 *
 * Lines that are not an answer to the request awaited (an extension's own output on stdout,
 * any other JSON value) are passed over. Each request is sent only once the one before it is
 * answered.
 *
 * A change is confirmed only when the list after it shows the row as asked. When native
 * answered the change but the list after it never came (time, cancel, an exit), `save` says it
 * was answered and `confirmed` is false: the setting may be saved, and the state has to be
 * read again (`SELECTION_NOT_CONFIRMED`).
 *
 * Starting that CLI loads its extensions: their code runs as when the user starts `aelix`.
 */
export async function converseSelections(
  run: SelectionRun,
  change?: { key: string; enabled: boolean }
): Promise<SelectionOutcome> {
  let failure: ExtensionFailure | undefined;
  let selections: NativeSelection[] | undefined;
  let save: TerminalSelectionSave | undefined;
  // Request IDs of this conversation alone: an answer meant for another (an extension's own
  // output, a stale line) never counts.
  const conversation = randomBytes(6).toString('hex');
  const LIST = `studio-selections-list-${conversation}`;
  const SET = `studio-selections-set-${conversation}`;
  const AFTER = `studio-selections-after-${conversation}`;
  let awaiting = LIST;
  let target: NativeSelection | undefined;
  const result = await runToExit(
    run.spawn,
    { command: run.command, args: [...run.args, ...SELECTION_ARGUMENTS], env: run.env, cwd: run.cwd },
    {
      timeoutMs: run.timeoutMs,
      ...run.ending,
      redact: true,
      mask: run.mask,
      input: request(LIST, 'selections/list', { kind: 'extension' }),
      closeInput: (line, write) => {
        let reply: unknown;
        try {
          reply = JSON.parse(line);
        } catch {
          return false;
        }
        // Native's response envelope: `{id, type: "response", command, success, data?}`.
        if (!isObject(reply) || reply.id !== awaiting || reply.type !== 'response' || reply.command !== CONTROL)
          return false;
        const answer = reply as Reply;
        if (answer.success !== true) {
          const reason = text(answer.error) ?? 'native refused the request';
          // A refused change wrote nothing (ADR-0305 D4: refusals come before the save).
          if (awaiting === SET) save = undefined;
          failure =
            awaiting === LIST
              ? new ExtensionFailure('SELECTIONS_UNSUPPORTED', [reason])
              : awaiting === SET
                ? new ExtensionFailure('SELECTION_REFUSED', [reason])
                : new ExtensionFailure('SELECTION_NOT_CONFIRMED', [reason]);
          return true;
        }
        if (awaiting === SET) {
          // What a save answers: the files it wrote and the rows it changed. Anything else is no answer to it.
          if (!isObject(answer.data) || !Array.isArray(answer.data.written) || !Array.isArray(answer.data.changed)) {
            failure = new ExtensionFailure('SELECTION_NOT_CONFIRMED', [
              'native answered the change without its result',
            ]);
            return true;
          }
          save = { ...saveAnswer(answer.data), confirmed: false };
          awaiting = AFTER;
          write(request(AFTER, 'selections/list', { kind: 'extension' }));
          return false;
        }
        const rows = selectionRows(answer.data);
        if (!rows) {
          failure = new ExtensionFailure(save ? 'SELECTION_NOT_CONFIRMED' : 'SELECTIONS_UNSUPPORTED', [
            'native answered without extension rows',
          ]);
          return true;
        }
        selections = rows;
        if (awaiting === AFTER || !change) {
          if (save && target && change) {
            const now = rows.find((row) => row.native === target?.native);
            save = { ...save, confirmed: now?.on === change.enabled };
            if (!save.confirmed)
              failure = new ExtensionFailure('SELECTION_NOT_CONFIRMED', [
                'native answered the change, but the list after it does not show it',
              ]);
          }
          return true;
        }
        target = rows.find((candidate) => candidate.key === change.key);
        if (!target) {
          failure = new ExtensionFailure('NOT_FOUND', [
            'the extension is no longer in that CLI; check the state again',
          ]);
          return true;
        }
        if (target.refusal !== null) {
          failure = new ExtensionFailure('SELECTION_REFUSED', [target.refusal]);
          return true;
        }
        awaiting = SET;
        // Sent: from here on the setting may be saved, whatever comes back.
        save = { answered: false, written: 0, changed: 0, mismatches: [], confirmed: false };
        write(
          request(SET, 'selections/set', {
            kind: 'extension',
            scope: 'global',
            changes: [{ key: target.native, on: change.enabled }],
          })
        );
        return false;
      },
    }
  );
  const ended = (code: 'CANCELLED' | 'TIMEOUT' | 'SELECTIONS_NOT_ANSWERED', reason: string): SelectionOutcome => ({
    selections,
    save,
    // After an answered change the setting may be saved: that is what the user must know.
    failure: new ExtensionFailure(save ? 'SELECTION_NOT_CONFIRMED' : code, [reason], result.output),
    result,
  });
  if (failure)
    return { selections, save, failure: new ExtensionFailure(failure.code, failure.detail, result.output), result };
  if (result.cancelled) return ended('CANCELLED', 'the change was stopped');
  if (result.timedOut) return ended('TIMEOUT', 'that CLI took too long to answer');
  // A change counts only once the list after it showed it (`confirmed`).
  if (!selections || (change && !save?.confirmed))
    return ended('SELECTIONS_NOT_ANSWERED', `that CLI ended with exit code ${String(result.code)} before it answered`);
  return { selections, save, result };
}
