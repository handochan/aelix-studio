import { describe, expect, it } from 'vitest';
import {
  isChildCard,
  presentChildRecord,
  readCardChild,
} from '@/renderer/pages/conversation/Messages/acp/SubagentProgress/cardChildren';
import type { ChildEvent, ChildRecord } from '@/renderer/services/runtime/ChildRecords';

const EPOCH = 'bb91de8c2a574845aefc7348cd6cf1ea';
const record = (events: ChildEvent[], extra: Partial<ChildRecord> = {}): ChildRecord => ({
  id: 'sub-b',
  epoch: EPOCH,
  cardId: 'aelix-child:sub-b',
  parentToolCallId: null,
  profile: 'worker',
  state: 'running',
  end: null,
  wrappingUp: false,
  identitySeq: 1,
  knownSeq: events.at(-1)?.seq ?? 0,
  lowSeq: 1,
  cursor: events.at(-1)?.seq ?? 0,
  events,
  gaps: [],
  recovering: false,
  trimmed: false,
  expanded: false,
  probing: false,
  readFailures: 0,
  retryScheduled: false,
  retryAfterMs: null,
  read: 'open',
  live: true,
  ...extra,
});

describe('S3 child record presentation', () => {
  it('closes a tool start with its own end by call ID', () => {
    const view = presentChildRecord(
      record([
        { kind: 'toolStart', seq: 1, callId: 't1', name: 'read', args: 'a.txt' },
        { kind: 'toolStart', seq: 2, callId: 't2', name: 'write', args: '' },
        { kind: 'toolEnd', seq: 3, callId: 't1', status: 'ok' },
        { kind: 'toolEnd', seq: 4, callId: 't9', status: 'ok' },
      ])
    );
    expect(view.items.map((item) => (item.kind === 'tool' ? [item.callId, item.status] : item.kind))).toEqual([
      ['t1', 'ok'],
      ['t2', 'running'],
      ['t9', 'ok'],
    ]);
  });

  it.each([
    ['ok', 'ok'],
    ['failed', 'error'],
    ['no_result', 'noResult'],
    ['a later word', 'other'],
  ])('shows a tool that native ended as "%s" as %s', (status, shown) => {
    const view = presentChildRecord(record([{ kind: 'toolEnd', seq: 1, callId: 't1', status }]));
    expect(view.items).toEqual([expect.objectContaining({ kind: 'tool', status: shown })]);
  });

  it('says that a child may be stuck, and adds nothing when the mark is cleared', () => {
    const view = presentChildRecord(
      record([
        { kind: 'stuck', seq: 1, stuck: 'repeat' },
        { kind: 'stuck', seq: 2, stuck: null },
      ])
    );
    expect(view.items).toEqual([{ kind: 'stuck', key: 'seq:1', stuck: 'repeat' }]);
  });

  it('places one missing marker where the delivered records resume', () => {
    const view = presentChildRecord(
      record(
        [
          { kind: 'text', seq: 1, text: 'before' },
          { kind: 'text', seq: 4, text: 'after' },
        ],
        { gaps: [{ from: 2, through: 3 }] }
      )
    );
    expect(view.items.map((item) => item.kind)).toEqual(['text', 'gap', 'text']);
    expect(view.items[1]).toMatchObject({ from: 2, through: 3 });
  });

  it('shows each approval step as native recorded it, and an unknown one only as closed', () => {
    const steps = ['asked', 'withdrawn', 'asked', 'allowed', 'asked', 'denied', 'expired'];
    const view = presentChildRecord(
      record(steps.map((step, index) => ({ kind: 'approval', seq: index + 1, callId: 't9', toolName: 'bash', step })))
    );
    expect(view.items.map((item) => item.kind === 'approval' && item.step)).toEqual([...steps.slice(0, 6), 'closed']);
  });

  it('binds records to agent cards and per-child cards, never to a nested child tool', () => {
    const child = { 'aelix/child': { id: 'sub-b', epoch: EPOCH, seq: 5, event: 'tool_start' } };
    expect(isChildCard('aelix-child:sub-b', undefined)).toBe(true);
    expect(isChildCard('call-1', { 'aelix/subagents': { version: 1, children: [] } })).toBe(true);
    expect(isChildCard('sub-b:t9', { ...child, parentToolCallId: 'aelix-child:sub-b' })).toBe(false);
    expect(isChildCard('call-3', { other: true })).toBe(false);
  });

  it('reads the epoch and adapter close of a saved card', () => {
    const meta = { 'aelix/child': { id: 'sub-a', epoch: EPOCH, seq: 5, event: 'state', closedBy: 'adapter' } };
    expect(readCardChild(meta)).toEqual({ epoch: EPOCH, closedByAdapter: true });
    expect(readCardChild({})).toEqual({ closedByAdapter: false });
  });
});
