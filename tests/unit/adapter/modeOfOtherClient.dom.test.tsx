/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A phone and the desktop can show the same chat. When one of them switches the permission, the Host tells the other one
 * nothing. The page must not go on naming a permission that is no longer in force.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));

import { useAcpConfigOptions, type AcpConfigOptionsPort } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { TeamPermissionProvider, useTeamPermission } from '@/renderer/pages/team/hooks/TeamPermissionContext';
import {
  onConversationRuntimeReady,
  resetEnsureConversationRuntimeStateForTests,
} from '@/renderer/pages/conversation/utils/ensureConversationRuntime';

const ENSURE = 'conversation.ensureRuntime';
const SET = 'acpConversation.setConfigOption';
const FRAMES = 'acpConversation.responseStream';

/** What the agent works with, whoever has switched it. */
let mode = 'default';
let count = 0;
let chat = '';
const options = (current_value = mode) => [
  {
    id: 'permission_mode',
    category: 'mode',
    option_type: 'select',
    current_value,
    options: [{ value: 'default' }, { value: 'yolo' }],
  },
];
const runs = (recovered = false) => ({ recovered, config_options: options(), runtime: {} });
const later = <T,>() => {
  let resolve!: (value: T) => void;
  return { answer: new Promise<T>((done) => (resolve = done)), resolve };
};

/** The permission that the page names. A click chooses full auto. */
const Pill: React.FC<{ port?: AcpConfigOptionsPort }> = ({ port }) => {
  const { mode: shown, setConfigOption } = useAcpConfigOptions({ conversation_id: chat, configOptionsPort: port });
  const choose = () => void setConfigOption('permission_mode', 'yolo').catch(() => {});
  return (
    <p data-testid='pill' onClick={choose}>
      {shown?.currentValue ?? 'unknown'}
    </p>
  );
};
const pill = () => screen.getByTestId('pill').textContent;
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
const open = async (port?: AcpConfigOptionsPort) => {
  render(<Pill port={port} />);
  await settle();
};
const look = () => act(async () => void window.dispatchEvent(new Event('focus')));
const frame = (type: string, conversation_id = chat) => act(async () => bridge.emit(FRAMES, { conversation_id, type }));
const show = (state: 'visible' | 'hidden') =>
  act(async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });

/** The box of a member. The button stands for the leader's box, which has just switched the permission. */
const TeamBoxes: React.FC = () => {
  const team = useTeamPermission()!;
  return (
    <>
      <p data-testid='leader' onClick={() => void team.propagateMode('yolo').catch(() => {})} />
      <Pill port={team.configOptionsPort} />
    </>
  );
};

describe('a permission that the leader of a Team switches', () => {
  const READ = 'team.getConfigOptions';
  const SWITCH = 'team.setSessionMode';

  beforeEach(() => {
    bridge.reset();
    mode = 'default';
    chat = `member-${++count}`;
    bridge.replies.set(READ, () => ({ config_options: options() }));
  });
  afterEach(cleanup);

  const openTeam = async () => {
    render(
      <TeamPermissionProvider
        team_id='team'
        isLeaderAgent
        leaderConversationId='leader'
        allConversationIds={['leader', chat]}
        runtimeStartingConversationIds={new Set()}
      >
        <TeamBoxes />
      </TeamPermissionProvider>
    );
    await settle();
  };

  it.each<[string, () => unknown]>([
    ['at once', () => void (mode = 'yolo')],
    [
      'also when the switch failed for another member',
      () => {
        mode = 'yolo';
        throw new Error('incomplete');
      },
    ],
  ])('is shown in the box of a member, %s', async (_when, answer) => {
    bridge.replies.set(SWITCH, answer);
    await openTeam();
    expect(pill()).toBe('default');
    const before = bridge.asked(READ).length;
    fireEvent.click(screen.getByTestId('leader'));
    await settle();
    expect(pill()).toBe('yolo');
    expect(bridge.asked(READ).slice(before)).toContainEqual({ team_id: 'team', conversation_id: chat });
  });

  it('is not asked for in the box of a member that has not started', async () => {
    bridge.replies.set(READ, () => Promise.reject(new Error('The member does not run')));
    bridge.replies.set(SWITCH, () => void (mode = 'yolo'));
    await openTeam();
    const before = bridge.asked(READ).length;
    fireEvent.click(screen.getByTestId('leader'));
    await settle();
    expect(bridge.asked(SWITCH)).toHaveLength(1);
    expect(bridge.asked(READ).slice(before)).not.toContainEqual({ team_id: 'team', conversation_id: chat });
  });
});

describe('a permission that another client switches', () => {
  beforeEach(() => {
    bridge.reset();
    resetEnsureConversationRuntimeStateForTests();
    mode = 'default';
    chat = `chat-${++count}`;
    bridge.replies.set(ENSURE, () => runs());
    bridge.replies.set(SET, ({ value }: { value: string }) => {
      mode = value;
      return { confirmation: 'observed', config_options: options() };
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the window gets the focus', look],
    ['the page is visible again', () => show('visible')],
    ['a turn starts', () => frame('start')],
  ])('is shown when %s', async (_when, happens) => {
    await open();
    expect(pill()).toBe('default');
    mode = 'yolo';
    await happens();
    await settle();
    expect(pill()).toBe('yolo');
  });

  it('is shown for a member of a Team, whose options come from the Team', async () => {
    const load = vi.fn(async () => options());
    await open({ load } as unknown as AcpConfigOptionsPort);
    mode = 'yolo';
    await look();
    await settle();
    expect(pill()).toBe('yolo');
    expect(bridge.asked(ENSURE)).toHaveLength(0);
  });

  it('never takes the place of the one that was just chosen here', async () => {
    await open();
    const set = later<unknown>();
    bridge.replies.set(SET, () => set.answer);
    fireEvent.click(screen.getByTestId('pill'));
    await settle();
    // While the Host works on the choice, the page is looked at. That answer still has the old permission, and is slow.
    const old = later<unknown>();
    bridge.replies.set(ENSURE, () => old.answer);
    await look();
    mode = 'yolo';
    await act(async () => set.resolve({ confirmation: 'observed', config_options: options('yolo') }));
    await settle();
    expect(pill()).toBe('yolo');
    await act(async () => old.resolve({ ...runs(), config_options: options('default') }));
    await settle();
    expect(pill()).toBe('yolo');
  });

  it.each(['finish', 'error'])(
    'is not asked for at the end of a turn (%s), when its agent can be ending',
    async (end) => {
      await open();
      const before = bridge.asked(ENSURE).length;
      await frame(end);
      await settle();
      expect(bridge.asked(ENSURE)).toHaveLength(before);
    }
  );

  it('is not asked for while nobody can see the page, or when another chat works', async () => {
    await open();
    const before = bridge.asked(ENSURE).length;
    await frame('start', 'another-chat');
    await show('hidden');
    await frame('start');
    await look();
    await settle();
    expect(bridge.asked(ENSURE)).toHaveLength(before);
  });

  it('does not start an agent for a page that could not open its session', async () => {
    bridge.replies.set(ENSURE, () => Promise.reject(new Error('The terminal has this session')));
    await open();
    const before = bridge.asked(ENSURE).length;
    await look();
    await frame('start');
    await settle();
    expect(bridge.asked(ENSURE)).toHaveLength(before);
  });

  it('is no news for the rest of the page, unless the agent had to start', async () => {
    await open();
    const ready = vi.fn();
    const stop = onConversationRuntimeReady(chat, ready);
    await look();
    await settle();
    expect(ready).not.toHaveBeenCalled();
    bridge.replies.set(ENSURE, () => runs(true));
    await look();
    await settle();
    expect(ready).toHaveBeenCalledOnce();
    stop();
  });
});
