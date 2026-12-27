/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import type { NativeSession } from '@/common/types/platform/acpTypes';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  open: vi.fn(),
  navigate: vi.fn(),
  emit: vi.fn(),
  error: vi.fn(),
  collapsed: new Set<string>(),
  timeline: [] as unknown[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('.').at(-1), i18n: { language: 'en-US' } }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useParams: () => ({}) }));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { listNativeSessions: { invoke: mocks.list }, openNativeSession: { invoke: mocks.open } },
  },
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: mocks.emit } }));
vi.mock('@arco-design/web-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arco-design/web-react')>()),
  Message: { error: mocks.error },
}));

// The sidebar around the section, without its other data sources.
vi.mock('@/renderer/components/base/AionModal', () => ({ default: () => null }));
vi.mock('@/renderer/pages/cron', () => ({ useCronJobsMap: () => ({ setActiveConversation: () => {} }) }));
vi.mock('@/renderer/pages/conversation/GroupedHistory/ConversationRow', () => ({ default: () => 'Conversation' }));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversations', () => ({
  useConversations: () => ({
    conversations: [],
    pinnedConversations: [],
    timelineSections: mocks.timeline,
    expandedWorkspaces: [],
    collapsedSections: mocks.collapsed,
    isConversationGenerating: () => false,
    isConversationWaitingConfirmation: () => false,
    hasCompletionUnread: () => false,
    isManualUnread: () => false,
  }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationActions', () => ({
  useConversationActions: () => ({ renameModalName: '', archiveProjectTarget: null }),
}));

import WorkspaceGroupedHistory from '@/renderer/pages/conversation/GroupedHistory';

const session = (index: number, title = `Session ${index}`): NativeSession => ({
  session_id: `native-${index}`,
  title,
  workspace: index % 2 ? '/work/한글 폴더' : 'C:\\work\\app',
  updated_at: 1_797_724_800_000,
});
const listed = (sessions: NativeSession[], supported = true) => mocks.list.mockResolvedValue({ supported, sessions });
const notFound = () =>
  new BackendHttpError({ method: 'GET', path: '/api/native-sessions', status: 404, body: { error: 'Not found' } });

const renderSidebar = async (props: Partial<React.ComponentProps<typeof WorkspaceGroupedHistory>> = {}) => {
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnFocus: false }}>
      <WorkspaceGroupedHistory {...props} />
    </SWRConfig>
  );
  await act(async () => {});
};
const section = () => screen.queryByTestId('cli-sessions');

describe('Aelix CLI sessions in the sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.collapsed.clear();
    mocks.timeline = [];
  });

  it.each([
    ['below the conversations', [{ timeline: 'Today', items: [{ type: 'conversation', conversation: { id: 'c' } }] }]],
    ['in an app without conversations', []],
  ])('lists them with their folder %s', async (_name, timeline) => {
    mocks.timeline = timeline;
    listed([session(1), session(2, '')]);
    await renderSidebar();
    expect(document.body.textContent?.endsWith('Session 1한글 폴더untitledapp')).toBe(true);
    expect(screen.queryAllByText(/Conversation/)).toHaveLength(timeline.length);
  });

  it.each([
    ['the host cannot list them', () => mocks.list.mockRejectedValue(notFound())],
    ['the agent cannot list them', () => listed([session(1)], false)],
    ['there are none', () => listed([])],
  ])('shows no section when %s', async (_name, prepare) => {
    prepare();
    await renderSidebar();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(section()).toBeNull();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('does not ask for them while the sidebar is folded or selects conversations', async () => {
    listed([session(1)]);
    await renderSidebar({ collapsed: true });
    await renderSidebar({ batchMode: true });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('shows ten at a time and hides them with the section', async () => {
    listed(Array.from({ length: 12 }, (_, index) => session(index)));
    await renderSidebar();
    expect(screen.getAllByText(/^Session/)).toHaveLength(10);
    fireEvent.click(screen.getByText('showMore'));
    expect(screen.getAllByText(/^Session/)).toHaveLength(12);
    expect(screen.queryByText('showMore')).toBeNull();
  });

  it('says at the end of a cut-off list that older sessions are missing', async () => {
    const sessions = Array.from({ length: 12 }, (_, index) => session(index));
    mocks.list.mockResolvedValue({ supported: true, partial: true, sessions });
    await renderSidebar();
    expect(screen.queryByText('partial')).toBeNull();
    fireEvent.click(screen.getByText('showMore'));
    expect(screen.getByText('partial')).toBeInTheDocument();
  });

  it('keeps only the header of a folded section', async () => {
    mocks.collapsed.add('cli-sessions');
    listed([session(1)]);
    await renderSidebar();
    expect(section()).toHaveTextContent('title');
    expect(screen.queryByText('Session 1')).toBeNull();
  });

  it('opens a session once and moves it to the conversations', async () => {
    listed([session(1), session(2)]);
    let finish!: (conversation: { id: string }) => void;
    mocks.open.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSessionClick = vi.fn();
    await renderSidebar({ onSessionClick });

    fireEvent.click(screen.getByText('Session 1'));
    fireEvent.click(screen.getByText('Session 1'));
    fireEvent.click(screen.getByText('Session 2'));
    expect(mocks.open.mock.calls).toEqual([[{ session_id: 'native-1' }]]);
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => finish({ id: 'conversation-1' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/conversation/conversation-1');
    expect(mocks.emit).toHaveBeenCalledWith('chat.history.refresh');
    expect(onSessionClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Session 1')).toBeNull();
    expect(screen.getByText('Session 2')).toBeInTheDocument();
  });

  it('explains a failed open and reads the list again when the session is gone', async () => {
    listed([session(1)]);
    mocks.open.mockRejectedValueOnce(new Error('offline'));
    await renderSidebar();
    fireEvent.click(screen.getByText('Session 1'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('openFailed'));
    expect(mocks.list).toHaveBeenCalledTimes(1);

    listed([]);
    mocks.open.mockRejectedValueOnce(notFound());
    fireEvent.click(screen.getByText('Session 1'));
    await waitFor(() => expect(mocks.error).toHaveBeenLastCalledWith('gone'));
    await waitFor(() => expect(section()).toBeNull());
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('reads the list again on request', async () => {
    listed([session(1)]);
    await renderSidebar();
    listed([session(2), session(1)]);
    fireEvent.click(screen.getByLabelText('refresh'));
    expect(await screen.findByText('Session 2')).toBeInTheDocument();
  });

  it('reads the list again when the user returns to the window, at most once a minute', async () => {
    listed([session(1)]);
    await renderSidebar();
    listed([session(2), session(1)]);
    // SWR handles the event in a timer of its own.
    const focus = () =>
      act(async () => {
        window.dispatchEvent(new Event('focus'));
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    await focus();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await focus();
    clock.mockRestore();
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Session 2')).toBeInTheDocument();
  });
});
