import { describe, expect, it, vi } from 'vitest';
import type { IConfirmation } from '@/common/chat/chatLib';
import { watchPendingConfirmations } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import { CONVERSATION, questionRow } from '../../../fixtures/studio-93-s3/host';

const { pending } = vi.hoisted(() => ({ pending: vi.fn() }));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      responseStream: { on: () => () => {} },
      confirmation: { list: { invoke: pending }, remove: { on: () => () => {} } },
    },
  },
}));
vi.mock('@/common/adapter/httpBridge', () => ({ wsEmitter: () => ({ on: () => () => {} }) }));

describe('ordinary confirmation recovery in an S3 chat', () => {
  it('leaves a scoped question to the S3 model instead of building an ordinary card', async () => {
    const ordinary: IConfirmation = { id: 'tool-1', call_id: 'tool-1', description: '', options: [] };
    pending.mockResolvedValueOnce([questionRow('p-1'), ordinary]);
    const list = vi.fn();
    const off = watchPendingConfirmations(CONVERSATION, { list, arrive: vi.fn(), remove: vi.fn() });
    await vi.waitFor(() => expect(list).toHaveBeenCalledWith([ordinary], new Set()));
    off();
  });
});
