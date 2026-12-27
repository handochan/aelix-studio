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
  update: vi.fn(),
  navigate: vi.fn(),
  location: { key: 'first' },
  emit: vi.fn(),
  error: vi.fn(),
  collapsed: new Set<string>(),
  timeline: [] as unknown[],
  inlineTooltips: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.split('.').at(-1), i18n: { language: 'en-US' } }),
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => mocks.location,
  useParams: () => ({}),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      listNativeSessions: { invoke: mocks.list },
      openNativeSession: { invoke: mocks.open },
      update: { invoke: mocks.update },
    },
  },
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: mocks.emit } }));
vi.mock('@arco-design/web-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arco-design/web-react')>()),
  Message: { error: mocks.error },
  // jsdom does not open the popup, so a test can ask for its content in place.
  Tooltip: ({ children, content }: { children?: React.ReactNode; content?: React.ReactNode }) => (
    <>
      {children}
      {mocks.inlineTooltips && content}
    </>
  ),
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

import SiderItem from '@/renderer/components/layout/Sider/SiderItem';
import WorkspaceGroupedHistory from '@/renderer/pages/conversation/GroupedHistory';

const session = (index: number, title = `Session ${index}`): NativeSession => ({
  session_id: `native-${index}`,
  title,
  workspace: index % 2 ? '/work/한글 폴더' : 'C:\\work\\app',
  updated_at: 1_797_724_800_000,
});
const listed = (sessions: NativeSession[], supported = true) => mocks.list.mockResolvedValue({ supported, sessions });
const refused = (status: number) =>
  new BackendHttpError({ method: 'GET', path: '/api/native-sessions', status, body: { error: 'Refused' } });

const renderSidebar = async (props: Partial<React.ComponentProps<typeof WorkspaceGroupedHistory>> = {}) => {
  const cache = new Map();
  const sidebar = () => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, errorRetryInterval: 1, revalidateOnFocus: false }}>
      <WorkspaceGroupedHistory {...props} />
    </SWRConfig>
  );
  const { rerender } = render(sidebar());
  await act(async () => {});
  return () => act(async () => rerender(sidebar()));
};
const rows = () => screen.queryAllByText(/^Session/).map((row) => row.textContent);
const section = () => screen.queryByTestId('cli-sessions');

describe('Aelix CLI sessions in the sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.collapsed.clear();
    mocks.timeline = [];
    mocks.location = { key: 'first' };
    mocks.inlineTooltips = false;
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
    ['the host cannot list them', () => mocks.list.mockRejectedValue(refused(404))],
    ['the agent cannot list them', () => listed([session(1)], false)],
    ['there are none', () => listed([])],
  ])('shows no section when %s', async (_name, prepare) => {
    prepare();
    await renderSidebar();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(section()).toBeNull();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('says that the list could not be read, and does not retry by itself', async () => {
    mocks.list.mockRejectedValue(refused(502));
    await renderSidebar();
    expect(section()).toHaveTextContent('listFailed');
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));
    expect(mocks.list).toHaveBeenCalledTimes(1);

    listed([session(1)]);
    fireEvent.click(screen.getByLabelText('refresh'));
    expect(await screen.findByText('Session 1')).toBeInTheDocument();
    expect(screen.queryByText('listFailed')).toBeNull();

    mocks.list.mockRejectedValue(refused(502));
    fireEvent.click(screen.getByLabelText('refresh'));
    expect(await screen.findByText('listFailed')).toBeInTheDocument();
    expect(rows()).toEqual(['Session 1']);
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

  it('says on the first page that sessions are missing', async () => {
    const sessions = Array.from({ length: 12 }, (_, index) => session(index));
    mocks.list.mockResolvedValue({ supported: true, partial: true, sessions });
    await renderSidebar();
    expect(screen.getByText('showMore')).toBeInTheDocument();
    expect(screen.getByText('partial')).toBeInTheDocument();
  });

  it('says so, too, when no session could be read at all', async () => {
    mocks.list.mockResolvedValue({ supported: true, partial: true, sessions: [] });
    await renderSidebar();
    expect(section()).toHaveTextContent('partial');

    listed([session(1)]);
    fireEvent.click(screen.getByLabelText('refresh'));
    expect(await screen.findByText('Session 1')).toBeInTheDocument();
    expect(screen.queryByText('partial')).toBeNull();
  });

  it('finds a session in a long list by its title or folder', async () => {
    listed([
      ...Array.from({ length: 10 }, (_, index) => session(index * 2)),
      { ...session(99, 'Session about Login'), workspace: '/srv/Billing' },
    ]);
    await renderSidebar();
    const filter = screen.getByLabelText('filter');
    for (const words of [' login ', 'billing']) {
      fireEvent.change(filter, { target: { value: words } });
      expect(rows()).toEqual(['Session about Login']);
    }
    fireEvent.change(filter, { target: { value: 'nothing like it' } });
    expect(section()).toHaveTextContent('noMatch');
    fireEvent.change(filter, { target: { value: '' } });
    expect(rows()).toHaveLength(10);
  });

  it('keeps the filter in reach when opening a found session leaves a list that fits', async () => {
    listed(Array.from({ length: 11 }, (_, index) => session(index)));
    mocks.open.mockResolvedValue({ id: 'conversation-10', name: 'Session 10' });
    await renderSidebar();
    fireEvent.change(screen.getByLabelText('filter'), { target: { value: 'session 10' } });
    fireEvent.click(screen.getByText('Session 10'));
    await waitFor(() => expect(section()).toHaveTextContent('noMatch'));

    fireEvent.change(screen.getByLabelText('filter'), { target: { value: '' } });
    expect(rows()).toHaveLength(10);
    expect(screen.queryByLabelText('filter')).toBeNull();
  });

  it('offers no filter for a list that fits', async () => {
    listed([session(1)]);
    await renderSidebar();
    expect(screen.queryByLabelText('filter')).toBeNull();
  });

  it('reads nothing while the section is folded', async () => {
    mocks.collapsed.add('cli-sessions');
    listed([session(1)]);
    const rerender = await renderSidebar();
    expect(section()).toHaveTextContent('title');
    expect(screen.queryByLabelText('refresh')).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();

    mocks.collapsed = new Set();
    await rerender();
    expect(rows()).toEqual(['Session 1']);
  });

  it('shows the whole path and the time of a session on hover, but no unknown time', async () => {
    mocks.inlineTooltips = true;
    listed([session(1), { ...session(2), updated_at: 0 }]);
    await renderSidebar();
    for (const [path, details] of [
      ['/work/한글 폴더', 3],
      ['C:\\work\\app', 2],
    ] as const) {
      expect(screen.getByText(path).parentElement?.childElementCount).toBe(details);
    }
  });

  it('opens a session once and moves it to the conversations', async () => {
    listed([session(1), session(2)]);
    let finish!: (conversation: { id: string; name: string }) => void;
    mocks.open.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSessionClick = vi.fn();
    await renderSidebar({ onSessionClick });

    expect(section()?.querySelector('.arco-spin')).toBeNull();
    fireEvent.click(screen.getByText('Session 1'));
    fireEvent.click(screen.getByText('Session 1'));
    fireEvent.click(screen.getByText('Session 2'));
    expect(section()?.querySelector('.arco-spin')).not.toBeNull();
    expect(mocks.open.mock.calls).toEqual([[{ session_id: 'native-1' }]]);
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => finish({ id: 'conversation-1', name: 'Session 1' }));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledWith('/conversation/conversation-1');
    expect(mocks.emit).toHaveBeenCalledWith('chat.history.refresh');
    expect(onSessionClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Session 1')).toBeNull();
    expect(screen.getByText('Session 2')).toBeInTheDocument();
  });

  it.each(['Enter', ' '])('opens a session with the keyboard: %j', async (key) => {
    listed([session(1)]);
    mocks.open.mockResolvedValue({ id: 'conversation-1', name: 'Session 1' });
    await renderSidebar();
    const row = screen.getByRole('button', { name: /Session 1/ });
    row.focus();
    expect(row).toHaveFocus();
    fireEvent.keyDown(row, { key: 'a' });
    expect(mocks.open).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key });
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/conversation/conversation-1'));
  });

  it('does not turn rows with a menu, such as teams, into buttons', () => {
    const menuItems = [{ key: 'rename', icon: null, label: 'Rename' }];
    render(<SiderItem icon={null} name='Team' onClick={() => {}} menuItems={menuItems} />);
    expect(screen.getByText('Team').closest('[role], [tabindex]')).toBeNull();
  });

  it('does not pull back a user who went somewhere else while the session opened', async () => {
    listed([session(1)]);
    let finish!: (conversation: { id: string; name: string }) => void;
    mocks.open.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSessionClick = vi.fn();
    const rerender = await renderSidebar({ onSessionClick });
    fireEvent.click(screen.getByText('Session 1'));
    mocks.location = { key: 'second' };
    await rerender();
    await act(async () => finish({ id: 'conversation-1', name: 'Session 1' }));
    expect(mocks.emit).toHaveBeenCalledWith('chat.history.refresh');
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(onSessionClick).not.toHaveBeenCalled();
  });

  it('names the conversation of a session without a title', async () => {
    listed([session(1, '')]);
    mocks.open.mockResolvedValue({ id: 'conversation-1', name: '' });
    await renderSidebar();
    fireEvent.click(screen.getByText('untitled'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
    const updates = { name: 'untitled', name_source: 'auto' };
    expect(mocks.update).toHaveBeenCalledWith({ id: 'conversation-1', updates });
  });

  it('opens the conversation even when it cannot be named', async () => {
    listed([session(1, '')]);
    mocks.open.mockResolvedValue({ id: 'conversation-1', name: '' });
    mocks.update.mockRejectedValueOnce(refused(500));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderSidebar();
    fireEvent.click(screen.getByText('untitled'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/conversation/conversation-1'));
    expect(mocks.emit).toHaveBeenCalledWith('chat.history.refresh');
    expect(mocks.error).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('explains a failed open and reads the list again when the session is gone', async () => {
    listed([session(1)]);
    mocks.open.mockRejectedValueOnce(new Error('offline'));
    await renderSidebar();
    fireEvent.click(screen.getByText('Session 1'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('openFailed'));
    expect(mocks.list).toHaveBeenCalledTimes(1);

    listed([]);
    mocks.open.mockRejectedValueOnce(refused(404));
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
