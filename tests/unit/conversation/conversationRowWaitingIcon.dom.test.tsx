/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TChatConversation } from '@/common/config/storage';

vi.mock('@/renderer/hooks/agent/usePresetAssistantInfo', () => ({
  usePresetAssistantInfo: () => ({ info: null }),
}));
vi.mock('@/renderer/utils/model/agentLogo', () => ({ useAgentLogos: () => ({}) }));
vi.mock('@/renderer/pages/cron', () => ({
  CronJobIndicator: () => null,
  useCronJobsMap: () => ({ getJobStatus: () => 'none', setActiveConversation: () => {} }),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationAssistantIdentity', () => ({
  resolveConversationLeadingMark: () => ({ kind: 'default' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

// The list around the rows, with the real folders and sections but without its other data sources.
const list = vi.hoisted(() => ({ waiting: new Set<string>(), pinned: [] as unknown[], sections: [] as unknown[] }));
vi.mock('@/renderer/hooks/context/ConversationHistoryContext', () => ({
  useConversationHistoryContext: () => ({
    conversations: [],
    isConversationGenerating: () => false,
    isConversationWaitingConfirmation: (id: string) => list.waiting.has(id),
    hasCompletionUnread: () => false,
    isManualUnread: () => false,
    setActiveConversation: () => {},
    groupedHistory: { pinnedConversations: list.pinned, timelineSections: list.sections },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn(), useParams: () => ({}) }));
vi.mock('@/renderer/components/base/AionModal', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/GroupedHistory/CliSessions', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationActions', () => ({
  useConversationActions: () => ({ renameModalName: '', archiveProjectTarget: null }),
}));

import WorkspaceGroupedHistory from '@/renderer/pages/conversation/GroupedHistory';
import ConversationRow from '@/renderer/pages/conversation/GroupedHistory/ConversationRow';
import type { ConversationRowProps } from '@/renderer/pages/conversation/GroupedHistory/types';

const conversation = {
  id: 'conv-1',
  name: 'Chat',
  type: 'acp',
  created_at: 1,
  modified_at: 1,
  extra: {},
} as unknown as TChatConversation;

const baseProps: ConversationRowProps = {
  conversation,
  isGenerating: false,
  isWaitingConfirmation: false,
  hasUnread: false,
  isManualUnread: false,
  collapsed: false,
  tooltipEnabled: false,
  batchMode: false,
  checked: false,
  selected: false,
  menuVisible: false,
  onToggleChecked: vi.fn(),
  onConversationClick: vi.fn(),
  onOpenMenu: vi.fn(),
  onMenuVisibleChange: vi.fn(),
  onEditStart: vi.fn(),
  onCreateCronTask: vi.fn(),
  onArchive: vi.fn(),
  onTogglePin: vi.fn(),
  onToggleManualUnread: vi.fn(),
  getJobStatus: () => 'none',
};

const renderRow = (props: Partial<ConversationRowProps>) => render(<ConversationRow {...baseProps} {...props} />);

describe('ConversationRow leading icon', () => {
  it('shows the waiting-confirmation icon (not the spinner) when waiting takes precedence over generating', () => {
    const { container } = renderRow({ isWaitingConfirmation: true, isGenerating: true });
    expect(screen.getByTestId('conversation-waiting-confirmation-conv-1')).toBeInTheDocument();
    expect(container.querySelector('.arco-spin')).toBeNull();
  });

  it('shows the generating spinner when generating but not waiting', () => {
    const { container } = renderRow({ isWaitingConfirmation: false, isGenerating: true });
    expect(screen.queryByTestId('conversation-waiting-confirmation-conv-1')).toBeNull();
    expect(container.querySelector('.arco-spin')).not.toBeNull();
  });

  it('shows neither the waiting icon nor the spinner when idle', () => {
    const { container } = renderRow({ isWaitingConfirmation: false, isGenerating: false });
    expect(screen.queryByTestId('conversation-waiting-confirmation-conv-1')).toBeNull();
    expect(container.querySelector('.arco-spin')).toBeNull();
  });

  it('does not show the waiting icon in batch mode (selection UI takes over)', () => {
    renderRow({ isWaitingConfirmation: true, batchMode: true });
    expect(screen.queryByTestId('conversation-waiting-confirmation-conv-1')).toBeNull();
  });
});

describe('a chat that waits where its row cannot be seen', () => {
  const chat = (id: string) => ({ ...conversation, id, name: `Chat ${id}` });
  const folder = (workspace: string, ...ids: string[]) => ({
    type: 'workspace',
    workspaceGroup: { workspace, display_name: `Folder ${workspace}`, conversations: ids.map(chat) },
  });
  const free = (id: string) => ({ type: 'conversation', conversation: chat(id) });
  const show = (props: Partial<React.ComponentProps<typeof WorkspaceGroupedHistory>> = {}) =>
    render(<WorkspaceGroupedHistory {...props} />);
  /** The marks from the top, by what they are on. Each one has a name for a screen reader. */
  const marks = () =>
    screen.queryAllByRole('img', { name: 'acp.subagents.approval.waiting' }).map((mark) => mark.dataset.testid);
  const click = (text: string) => fireEvent.click(screen.getByText(text));

  beforeEach(() => {
    localStorage.clear();
    // Only the folders of the first start are open. The folder of a new scheduled task comes later, and is closed.
    localStorage.setItem('aionui_workspace_expansion', '["/other"]');
    list.waiting = new Set(['two']);
    list.pinned = [];
    list.sections = [
      { timeline: 'today', items: [folder('/work', 'one', 'two'), folder('/other', 'three'), free('four')] },
    ];
  });

  it('marks its closed folder, and the chat itself when the folder is open', () => {
    show();
    expect(screen.queryByText('Chat two')).not.toBeInTheDocument();
    expect(marks()).toEqual(['folder-waiting-/work']);
    click('Folder /work');
    expect(marks()).toEqual(['conversation-waiting-confirmation-two']);
    click('Folder /work');
    expect(marks()).toEqual(['folder-waiting-/work']);
  });

  it('leaves the folder as soon as nothing in it waits any more', () => {
    const { rerender } = show();
    expect(marks()).toHaveLength(1);
    list.waiting = new Set();
    rerender(<WorkspaceGroupedHistory />);
    expect(marks()).toEqual([]);
    expect(screen.getByText('Folder /work')).toBeInTheDocument();
  });

  it.each([
    ['projects', 'two', 'projectsSection', 'folder-waiting-/work'],
    ['conversations', 'four', 'conversationsSection', 'conversation-waiting-confirmation-four'],
    ['pinned', 'five', 'pinnedSection', 'conversation-waiting-confirmation-five'],
  ])('marks the closed section "%s"', (section, waiting, label, inside) => {
    list.waiting = new Set([waiting]);
    list.pinned = [chat('five')];
    show();
    expect(marks()).toEqual([inside]);
    click(`conversation.history.${label}`);
    expect(marks()).toEqual([`section-waiting-${section}`]);
    click(`conversation.history.${label}`);
    expect(marks()).toEqual([inside]);
  });

  it('hides nothing and shows nothing more while chats are selected', () => {
    show({ batchMode: true });
    expect(marks()).toEqual([]);
  });
});
