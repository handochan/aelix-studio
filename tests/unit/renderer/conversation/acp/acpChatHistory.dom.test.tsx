/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { type ReactNode } from 'react';
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const { children, useMessageLstCache } = vi.hoisted(() => ({
  children: ({ children: content }: { children?: ReactNode }) => content,
  useMessageLstCache: vi.fn(),
}));

vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  MessageListLoadingProvider: children,
  MessageListProvider: children,
  MessagePaginationProvider: children,
  useMessageLstCache,
}));
vi.mock('@/renderer/pages/conversation/Messages/artifacts', () => ({ ConversationArtifactProvider: children }));
vi.mock('@/renderer/pages/conversation/Messages/acp/SubagentProgress', () => ({
  ChildRecordsProvider: children,
  NoticeBar: () => null,
  QuestionRows: () => null,
}));
vi.mock('@/renderer/pages/conversation/Messages/MessageList', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery', () => ({
  usePendingConfirmationsRecovery: () => {},
}));
vi.mock('@/renderer/pages/conversation/PlanBar/ConversationPlanBar', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/PlanBar/usePlanRecovery', () => ({ usePlanRecovery: () => {} }));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpE2EStreamInjector', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpSendBox', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/SessionHolder', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/platforms/acp/useAcpMessage', () => ({ useAcpMessage: () => ({}) }));
vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({ useTeamPermission: () => undefined }));

import AcpChat from '@/renderer/pages/conversation/platforms/acp/AcpChat';

it.each([
  ['aelix', true],
  ['claude', false],
])('reads the messages of %s again after its agent loaded the session: %s', (backend, agentKeepsHistory) => {
  render(<AcpChat conversation_id='conversation-1' backend={backend} />);
  expect(useMessageLstCache).toHaveBeenLastCalledWith('conversation-1', agentKeepsHistory, expect.any(Boolean));
});

it.each([
  ['aelix', undefined, true],
  // A member of a Team has no background agents.
  ['aelix', { loading: false }, false],
  ['claude', undefined, false],
])('knows whether %s works between turns (Team: %o): %s', (backend, teamRuntime, worksBetweenTurns) => {
  render(<AcpChat conversation_id='conversation-1' backend={backend} teamRuntime={teamRuntime as never} />);
  expect(useMessageLstCache).toHaveBeenLastCalledWith('conversation-1', expect.any(Boolean), worksBetweenTurns);
});
