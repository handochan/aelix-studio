import { runToExit, type RunResult, type Spawn } from '../../process.js';
import { ExtensionFailure, type TerminalSelection } from '../../types.js';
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

const LIST = 'studio-terminal-selections-list';
const SET = 'studio-terminal-selections-set';
const AFTER = 'studio-terminal-selections-after';

const request = (id: string, method: string, params: Record<string, unknown>): string =>
  JSON.stringify({ id, type: 'aelix_control', method, params }) + '\n';

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * The key a reply carries for a native selection key. Native's keys can hold the extension's
 * path (`installed:/Users/…/site-packages/x`), so replies get a keyed hash of it instead, which
 * `terminal_set_enabled` sends back and the helper matches against a fresh list.
 */
export const selectionKey = (native: string): string => opaqueId(`selection:${native}`);

/**
 * The rows of a `selections/list` answer that stand for extensions (not native's info rows),
 * with native's own key, which never leaves the helper.
 */
export function selectionRows(data: unknown): (TerminalSelection & { native: string })[] | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) return undefined;
  const rows: (TerminalSelection & { native: string })[] = [];
  for (const item of items as Row[]) {
    if (typeof item !== 'object' || item === null || item.role !== 'item') continue;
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

export type SelectionRun = {
  spawn: Spawn;
  command: string;
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type SelectionOutcome = { selections: TerminalSelection[]; result: RunResult };

/**
 * Talk to the user's `aelix --mode rpc` over control-v1 (aelix-ai #624, ADR-0305): read the
 * extension selection and, with `change`, turn one row off or on in the global scope and read
 * it again. `change.key` is a reply's key (`selectionKey`), matched against this list. Native writes `extensions` in its global `settings.json` with its own writer; the
 * extension kind applies at the next launch, which is every terminal run.
 *
 * Starting that CLI loads its extensions: their code runs as when the user starts `aelix`.
 *
 * @throws ExtensionFailure `SELECTIONS_UNSUPPORTED` when that CLI has no extension selection,
 * `NOT_FOUND` when the row is gone, `SELECTION_REFUSED` when native refuses the change,
 * `CANCELLED` and `TIMEOUT`
 */
export async function converseSelections(
  run: SelectionRun,
  change?: { key: string; enabled: boolean }
): Promise<SelectionOutcome> {
  let failure: ExtensionFailure | undefined;
  let selections: (TerminalSelection & { native: string })[] | undefined;
  const result = await runToExit(
    run.spawn,
    { command: run.command, args: SELECTION_ARGUMENTS, env: run.env, cwd: run.cwd },
    {
      timeoutMs: run.timeoutMs,
      signal: run.signal,
      redact: true,
      input: request(LIST, 'selections/list', { kind: 'extension' }),
      closeInput: (line, write) => {
        let reply: Reply;
        try {
          reply = JSON.parse(line) as Reply;
        } catch {
          return false;
        }
        if (reply.id !== LIST && reply.id !== SET && reply.id !== AFTER) return false;
        if (reply.success !== true) {
          const reason = text(reply.error) ?? 'native refused the request';
          failure =
            reply.id === LIST
              ? new ExtensionFailure('SELECTIONS_UNSUPPORTED', [reason.slice(0, 500)])
              : new ExtensionFailure('SELECTION_REFUSED', [reason.slice(0, 500)]);
          return true;
        }
        const rows = reply.id === SET ? [] : selectionRows(reply.data);
        if (!rows) {
          failure = new ExtensionFailure('SELECTIONS_UNSUPPORTED', ['native answered without extension rows']);
          return true;
        }
        if (reply.id === AFTER || (reply.id === LIST && !change)) {
          selections = rows;
          return true;
        }
        if (reply.id === SET) {
          write(request(AFTER, 'selections/list', { kind: 'extension' }));
          return false;
        }
        const row = rows.find((candidate) => candidate.key === change?.key);
        if (!row || !change) {
          failure = new ExtensionFailure('NOT_FOUND', [
            'the extension is no longer in that CLI; check the state again',
          ]);
          return true;
        }
        if (row.refusal !== null) {
          failure = new ExtensionFailure('SELECTION_REFUSED', [row.refusal.slice(0, 500)]);
          return true;
        }
        write(
          request(SET, 'selections/set', {
            kind: 'extension',
            scope: 'global',
            changes: [{ key: row.native, on: change.enabled }],
          })
        );
        return false;
      },
    }
  );
  if (result.cancelled) throw new ExtensionFailure('CANCELLED');
  if (result.timedOut) throw new ExtensionFailure('TIMEOUT', ['that CLI took too long to answer'], result.output);
  if (failure) throw new ExtensionFailure(failure.code, failure.detail, result.output);
  if (!selections)
    throw new ExtensionFailure(
      'SELECTIONS_UNSUPPORTED',
      [`that CLI ended with exit code ${String(result.code)} before it answered`],
      result.output
    );
  return { selections: selections.map(({ native: _native, ...row }) => row), result };
}
