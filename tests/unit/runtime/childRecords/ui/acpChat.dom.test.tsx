/** Where an ACP chat runs the S3 child model (Studio #93) and shows its rows and notice. */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionLockView } from '@/renderer/pages/conversation/platforms/acp/SessionHolder/useSessionLockView';

type ProviderProps = { conversationId: string; enabled: boolean; prepareRuntime?: unknown; children: React.ReactNode };
const { provider, team } = vi.hoisted(() => ({
  provider: vi.fn(),
  team: { current: null as { warmupSession: () => Promise<void> } | null },
}));
vi.mock('@/renderer/pages/conversation/Messages/acp/SubagentProgress', () => ({
  ChildRecordsProvider: ({ children, ...props }: ProviderProps) => {
    provider(props);
    return <div data-testid='s3'>{children}</div>;
  },
  QuestionRows: () => <i data-testid='question-rows' />,
  NoticeBar: () => <i data-testid='notice-bar' />,
}));
vi.mock('@/renderer/pages/conversation/Messages/MessageList', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/Messages/artifacts', () => ({
  ConversationArtifactProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => {
  const Pass = ({ children }: { children: React.ReactNode }) => <>{children}</>;
  return {
    MessageListProvider: Pass,
    MessageListLoadingProvider: Pass,
    MessagePaginationProvider: Pass,
    useMessageLstCache: vi.fn(),
  };
});
vi.mock('@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery', () => ({
  usePendingConfirmationsRecovery: vi.fn(),
}));
vi.mock('@/renderer/pages/conversation/PlanBar/usePlanRecovery', () => ({ usePlanRecovery: vi.fn() }));
vi.mock('@/renderer/pages/conversation/PlanBar/ConversationPlanBar', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpE2EStreamInjector', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpSendBox', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/SessionHolder', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/useAcpMessage', () => ({ useAcpMessage: () => ({}) }));
vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({ useTeamPermission: () => team.current }));
vi.mock('@/renderer/components/layout/FlexFullContainer', () => ({ default: () => null }));

import AcpChat from '@/renderer/pages/conversation/platforms/acp/AcpChat';

const view = { ensure: vi.fn(), onLeaseExpired: vi.fn() } as unknown as SessionLockView;

describe('S3 child model in an ACP chat', () => {
  beforeEach(() => {
    provider.mockClear();
    team.current = null;
  });

  it('runs for an Aelix chat, waits for that chat’s runtime and shows its rows and notice', () => {
    render(<AcpChat conversation_id='c-17' backend='aelix' sessionView={view} />);
    expect(provider).toHaveBeenLastCalledWith({
      conversationId: 'c-17',
      enabled: true,
      prepareRuntime: view.ensure,
    });
    const chat = within(screen.getByTestId('s3'));
    expect(chat.getByTestId('question-rows')).toBeInTheDocument();
    expect(chat.getByTestId('notice-bar')).toBeInTheDocument();
  });

  it.each([
    ['another agent', 'claude', false],
    ['a team chat', 'aelix', true],
  ])('stays off for %s', (_name, backend, inTeam) => {
    if (inTeam) team.current = { warmupSession: async () => {} };
    render(<AcpChat conversation_id='c-17' backend={backend} sessionView={view} />);
    expect(provider).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });
});
