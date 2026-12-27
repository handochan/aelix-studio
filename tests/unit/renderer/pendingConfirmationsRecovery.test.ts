import type { IConfirmation, TMessage } from '@/common/chat/chatLib';
import { describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import {
  buildPendingConfirmationMessage,
  hasPermissionMessageForCallId,
  removePermissionMessage,
  watchPendingConfirmations,
} from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';

const wire = vi.hoisted(() => ({
  pending: vi.fn<() => Promise<IConfirmation<unknown>[]>>(),
  confirm: vi.fn(),
  removed: new Set<(event: { conversation_id: string; id: string }) => void>(),
  streamed: new Set<(event: IResponseMessage) => void>(),
  reconnected: new Set<() => void>(),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      responseStream: {
        on: (run: (event: IResponseMessage) => void) => {
          wire.streamed.add(run);
          return () => wire.streamed.delete(run);
        },
      },
      confirmation: {
        list: { invoke: wire.pending },
        confirm: { invoke: wire.confirm },
        remove: {
          on: (run: (event: { conversation_id: string; id: string }) => void) => {
            wire.removed.add(run);
            return () => wire.removed.delete(run);
          },
        },
      },
    },
  },
}));

vi.mock('@/common/adapter/httpBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/common/adapter/httpBridge')>()),
  wsEmitter: () => ({
    on: (run: () => void) => {
      wire.reconnected.add(run);
      return () => wire.reconnected.delete(run);
    },
  }),
}));

const confirmation: IConfirmation<string> = {
  id: 'tool-1',
  call_id: 'tool-1',
  title: 'Write file',
  description: 'Write /tmp/current_time.txt',
  command_type: 'edit',
  options: [{ label: 'Allow', value: 'allow_once' }],
};

describe('pending confirmations recovery', () => {
  it('lets a removal win over a delayed list and retrieves new pending cards after reconnect', async () => {
    const old = { ...confirmation, id: 'studio-manual-old', call_id: 'studio-manual-old' };
    let complete!: (rows: IConfirmation<unknown>[]) => void;
    wire.pending.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      })
    );
    const list = vi.fn();
    const off = watchPendingConfirmations('conv-1', { list, arrive: vi.fn(), remove: vi.fn() });
    try {
      wire.removed.forEach((run) => run({ conversation_id: 'conv-1', id: old.id }));
      complete([old]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith([], new Set()));
      const current = { ...old, id: 'studio-manual-new', call_id: 'studio-manual-new' };
      wire.pending.mockResolvedValueOnce([current]);
      wire.reconnected.forEach((run) => run());
      await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith([current], new Set()));
      expect(wire.confirm).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('delivers a live bound card for this conversation only and keeps it across a list that has not seen it', async () => {
    let complete!: (rows: IConfirmation<unknown>[]) => void;
    wire.pending.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      })
    );
    const arrive = vi.fn();
    const list = vi.fn();
    const off = watchPendingConfirmations('conv-1', { list, arrive, remove: vi.fn() });
    try {
      const id = 'studio-manual-live';
      const card = { ...confirmation, id, call_id: id };
      const event = (conversation_id: string, msg_id: string) =>
        ({
          type: 'permission',
          conversation_id,
          msg_id,
          data: { ...card, id: msg_id, call_id: msg_id },
        }) as IResponseMessage;
      wire.streamed.forEach((run) => run(event('conv-2', id)));
      wire.streamed.forEach((run) => run(event('conv-1', 'tool-ordinary')));
      wire.streamed.forEach((run) => run(event('conv-1', id)));
      expect(arrive).toHaveBeenCalledTimes(1);
      expect(arrive).toHaveBeenCalledWith(expect.objectContaining({ id, call_id: id }));
      complete([]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledWith([], new Set([id])));
      expect(wire.confirm).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('builds a permission message with stable msg_id from confirmation id', () => {
    const message = buildPendingConfirmationMessage('conv-1', confirmation);

    expect(message.type).toBe('permission');
    expect(message.conversation_id).toBe('conv-1');
    expect(message.msg_id).toBe('confirmation:tool-1');
    expect(message.content.call_id).toBe('tool-1');
  });

  it('detects existing permission messages by call_id', () => {
    const list = [buildPendingConfirmationMessage('conv-1', confirmation)];

    expect(hasPermissionMessageForCallId(list, 'tool-1')).toBe(true);
    expect(hasPermissionMessageForCallId(list, 'tool-2')).toBe(false);
  });

  it('removes recovered permission messages by confirmation id or call_id', () => {
    const list = [
      buildPendingConfirmationMessage('conv-1', confirmation),
      { id: 'text-1', type: 'text', conversation_id: 'conv-1', content: { content: 'hello' } },
    ] as TMessage[];

    const result = removePermissionMessage(list, { id: 'tool-1', call_id: 'tool-1' });

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('text');
  });
});
