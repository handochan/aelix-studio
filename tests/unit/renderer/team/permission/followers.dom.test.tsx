/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * The Host here refuses another permission for a member that works, and forgets it, like the real one. The page must
 * then say which member does not follow, bring the last choice to it, and never leave it without asking unnoticed.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendHttpError } from '@/common/adapter/httpBridge';

const bridge = await vi.hoisted(async () => (await import('../../../_helpers/recordedBridge')).createRecordedBridge());
vi.mock('@/common', () => ({ ipcBridge: bridge.at('') }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, { names = '' } = {}) => `${key.split('.').at(-1)}(${names})` }),
}));
/** The chats have other names in every test, because their options are cached. */
const count = vi.hoisted(() => ({ run: 0 }));
vi.mock('@/renderer/pages/team/hooks/TeamTabsContext', () => ({
  useTeamTabs: () => ({
    assistants: ['a', 'b'].map((name) => ({
      conversation_id: `${name}-${count.run}`,
      assistant_name: name.toUpperCase(),
    })),
  }),
}));

import { useAcpConfigOptions } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { TeamPermissionProvider, useTeamPermission } from '@/renderer/pages/team/hooks/TeamPermissionContext';
import ClosedTeams from '@/renderer/pages/team/permission/ClosedTeams';
import FollowNotice from '@/renderer/pages/team/permission/FollowNotice';

type Mode = 'default' | 'yolo';
const GET = 'team.getConfigOptions';
const SET = 'team.setConfigOption';
const SWITCH = 'team.setSessionMode';

/** What the agents really have, whoever has set it. */
let modes: Record<string, Mode> = {};
const busy = new Set<string>();
const gone = new Set<string>();
const refused = (status: number, code = '') =>
  new BackendHttpError({ method: 'POST', path: '/', status, body: { code } });
const options = (mode: Mode) => ({
  config_options: [
    {
      id: 'permission_mode',
      category: 'mode',
      option_type: 'select',
      current_value: mode,
      options: [{ value: 'default' }, { value: 'yolo' }],
    },
  ],
});
const short = (id: string) => id.split('-')[0];
const long = (id: string) => `${id}-${count.run}`;

/** The box of an agent, with the two choices. */
const Box: React.FC<{ id: string }> = ({ id }) => {
  const team = useTeamPermission()!;
  const { mode, setConfigOption } = useAcpConfigOptions({
    conversation_id: id,
    configOptionsPort: team.configOptionsPort,
  });
  const choose = async (value: Mode) => {
    if (mode?.currentValue !== value) await setConfigOption('permission_mode', value);
    if (id === team.leaderConversationId) results.push(await team.propagateMode(value));
  };
  return (
    <p>
      <span data-testid={`${short(id)}-shows`}>{mode?.currentValue ?? 'nothing'}</span>
      {(['default', 'yolo'] as const).map((value) => (
        <i
          key={value}
          data-testid={`${short(id)}-${value}`}
          onClick={() => void choose(value).catch((error: Error) => results.push(error))}
        />
      ))}
    </p>
  );
};
let results: unknown[] = [];

const settle = (ms = 15) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const Page: React.FC<{ team_id: string; ids: string[] }> = ({ team_id, ids }) => (
  <TeamPermissionProvider
    team_id={team_id}
    isLeaderAgent
    leaderConversationId={ids[0]}
    allConversationIds={ids}
    runtimeStartingConversationIds={new Set()}
  >
    {ids.map((id) => (
      <Box key={id} id={id} />
    ))}
    <FollowNotice />
  </TeamPermissionProvider>
);
/** The window: what works without a page, and the page of a Team if one is open. */
const App: React.FC<{ page?: React.ReactNode }> = ({ page }) => (
  <>
    <ClosedTeams />
    {page}
  </>
);
const teamPage = () => <Page key='team' team_id='team' ids={['lead', 'a', 'b'].map(long)} />;
let view: ReturnType<typeof render>;
const open = async (lead: Mode, a: Mode, b: Mode) => {
  Object.assign(modes, { [long('lead')]: lead, [long('a')]: a, [long('b')]: b });
  view = render(<App page={teamPage()} />);
  await settle();
};
const show = async (page?: React.ReactNode) => {
  view.rerender(<App page={page} />);
  await settle();
};
const choose = async (id: string, mode: Mode) => {
  fireEvent.click(screen.getByTestId(`${id}-${mode}`));
  await settle();
};
const ends = async (id: string) => {
  busy.delete(long(id));
  await act(async () => bridge.emit('conversation.turnCompleted', { session_id: long(id) }));
  await settle();
};
const starts = async (id: string) => {
  busy.add(long(id));
  await act(async () => bridge.emit('acpConversation.responseStream', { type: 'start', conversation_id: long(id) }));
  await settle();
};
const notice = () => screen.queryByTestId('team-follow-notice')?.textContent ?? null;
const real = () => ['lead', 'a', 'b'].map((id) => modes[long(id)]).join(' ');
const given = () =>
  bridge.asked(SET).map((request) => {
    const { conversation_id, value } = request as { conversation_id: string; value: string };
    return `${short(conversation_id)}=${value}`;
  });

beforeEach(() => {
  count.run += 1;
  modes = {};
  results = [];
  busy.clear();
  gone.clear();
  bridge.reset();
  bridge.replies.set(GET, ({ conversation_id: id }: { conversation_id: string }) => {
    if (gone.has(id)) throw refused(409);
    return options(modes[id]);
  });
  bridge.replies.set(SET, ({ conversation_id: id, value }: { conversation_id: string; value: Mode }) => {
    if (gone.has(id) || busy.has(id)) throw refused(409);
    modes[id] = value;
    return { confirmation: 'observed', ...options(value) };
  });
  bridge.replies.set(SWITCH, ({ session_mode }: { session_mode: Mode }) => {
    const ids = Object.keys(modes).filter((id) => !gone.has(id));
    for (const id of ids) if (!busy.has(id)) modes[id] = session_mode;
    if (ids.some((id) => busy.has(id))) throw refused(400);
  });
  bridge.replies.set('conversation.get', ({ id }: { id: string }) => ({
    id,
    runtime: { is_processing: busy.has(id), turn_id: busy.has(id) ? 'turn' : undefined, state: 'running' },
  }));
});
afterEach(cleanup);

describe('a member that works while the permission of the leader changes', () => {
  it.each<[Mode, Mode, string]>([
    ['yolo', 'default', 'waitsWithoutAsking(A)'],
    ['default', 'yolo', 'waitsAsking(A)'],
  ])('is named at once and follows when it is done: from %s to %s', async (before, after, text) => {
    await open(before, before, before);
    busy.add(long('a'));
    await choose('lead', after);
    expect(notice()).toBe(text);
    expect(results).toEqual([false]);
    expect(real()).toBe(`${after} ${before} ${after}`);
    expect(screen.getByTestId('b-shows')).toHaveTextContent(after);

    await ends('a');
    expect(real()).toBe(`${after} ${after} ${after}`);
    expect(notice()).toBeNull();
    expect(screen.getByTestId('a-shows')).toHaveTextContent(after);
    // Once, and only for the member that was left.
    expect(given()).toEqual([`lead=${after}`, `a=${after}`]);
  });

  it('is named together with another one, and each follows on its own', async () => {
    await open('yolo', 'yolo', 'yolo');
    busy.add(long('a')).add(long('b'));
    await choose('lead', 'default');
    expect(notice()).toBe('waitsWithoutAsking(A, B)');
    await ends('b');
    expect(notice()).toBe('waitsWithoutAsking(A)');
    expect(real()).toBe('default yolo default');
    await ends('a');
    expect(notice()).toBeNull();
    expect(real()).toBe('default default default');
  });

  it('stays named with a button when it is refused again, and follows at the press', async () => {
    await open('yolo', 'yolo', 'yolo');
    busy.add(long('a'));
    await choose('lead', 'default');
    // The next turn begins at once.
    await act(async () => bridge.emit('conversation.turnCompleted', { session_id: long('a') }));
    await settle();
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    expect(given()).toEqual(['lead=default', 'a=default']);
    busy.delete(long('a'));
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(notice()).toBeNull();
    expect(real()).toBe('default default default');
  });

  it('follows without an event when its turn has ended in the meantime, or while the page was offline', async () => {
    await open('yolo', 'yolo', 'yolo');
    busy.add(long('a')).add(long('b'));
    const refuse = bridge.replies.get(SWITCH)!;
    bridge.replies.set(SWITCH, (request: never) => {
      try {
        return refuse(request);
      } finally {
        busy.delete(long('a'));
      }
    });
    await choose('lead', 'default');
    expect(notice()).toBe('waitsWithoutAsking(B)');
    expect(real()).toBe('default default yolo');
    busy.delete(long('b'));
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    expect(notice()).toBeNull();
    expect(real()).toBe('default default default');
  });

  it('is no failure when it has the chosen permission already', async () => {
    await open('yolo', 'default', 'yolo');
    busy.add(long('a'));
    await choose('lead', 'default');
    expect(results).toEqual([true]);
    expect(notice()).toBeNull();
    expect(real()).toBe('default default default');
  });

  it('is no reason to keep the error back when the leader does not have the choice itself', async () => {
    await open('default', 'yolo', 'yolo');
    // Another device lets the leader run without asking. It works now, like A, so the Host refuses both.
    modes[long('lead')] = 'yolo';
    busy.add(long('lead')).add(long('a'));
    await choose('lead', 'default');
    expect(results).toEqual([expect.any(BackendHttpError)]);
    expect(real()).toBe('yolo yolo default');
    expect(screen.getByTestId('lead-shows')).toHaveTextContent('yolo');
  });

  it('leaves an error that no member explains to the box of the leader', async () => {
    await open('yolo', 'default', 'default');
    bridge.replies.set(SWITCH, () => {
      throw refused(500);
    });
    await choose('lead', 'default');
    expect(results).toEqual([expect.any(BackendHttpError)]);
    expect(notice()).toBeNull();
  });
});

describe('the last choice', () => {
  it('of the leader counts: a member is not raised when the leader has gone back to asking', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    expect(notice()).toBe('waitsAsking(A)');
    await choose('lead', 'default');
    expect(notice()).toBeNull();
    await ends('a');
    expect(real()).toBe('default default default');
    expect(given().filter((step) => step.startsWith('a'))).toEqual([]);
  });

  it('counts, too, when it is made on another device, before or while the member is raised', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a')).add(long('b'));
    await choose('lead', 'yolo');
    // A phone makes the Team ask. This page is not told.
    modes[long('lead')] = 'default';
    await ends('a');
    expect(real()).toBe('default default default');

    modes[long('lead')] = 'yolo';
    const set = bridge.replies.get(SET)!;
    bridge.replies.set(SET, (request: never) => {
      modes[long('lead')] = 'default';
      return set(request);
    });
    await ends('b');
    expect(given().filter((step) => step.startsWith('b'))).toEqual(['b=yolo', 'b=default']);
    expect(real()).toBe('default default default');
  });

  it('waits for an attempt that is under way, so that it lands last', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    const set = bridge.replies.get(SET)!;
    let land = () => {};
    bridge.replies.set(SET, async (request: never) => {
      if ((request as { conversation_id: string }).conversation_id === long('a'))
        await new Promise<void>((resolve) => (land = resolve));
      return set(request);
    });
    await ends('a');
    await choose('lead', 'default');
    expect(bridge.asked(SWITCH)).toHaveLength(1);
    land();
    await settle();
    land();
    await settle();
    expect(bridge.asked(SWITCH)).toHaveLength(2);
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it('counts more than an answer that was on its way before it', async () => {
    await open('yolo', 'yolo', 'yolo');
    const get = bridge.replies.get(GET)!;
    const held: (() => void)[] = [];
    bridge.replies.set(GET, (request: never) => {
      const answer = get(request);
      const isLeader = (request as { conversation_id: string }).conversation_id === long('lead');
      return isLeader && held.length === 0 ? new Promise((resolve) => held.push(() => resolve(answer))) : answer;
    });
    // B is compared with the leader at the start of its turn. The leader changes before the answer is here.
    await starts('b');
    await choose('lead', 'default');
    expect(held).toHaveLength(1);
    held[0]();
    await settle();
    expect(notice()).toBe('waitsWithoutAsking(B)');
  });

  it('in the box of a member counts more than the one of the leader before it', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    busy.delete(long('a'));
    await choose('a', 'yolo');
    await choose('a', 'default');
    expect(notice()).toBeNull();
    await ends('a');
    expect(real()).toBe('yolo default yolo');
  });
});

describe('a member whose turn starts', () => {
  it('is named when it had no agent at the change and comes up with the former permission', async () => {
    await open('yolo', 'yolo', 'yolo');
    // The agent of A is starting for a message, with the permission from before. B works.
    gone.add(long('a'));
    busy.add(long('b'));
    await choose('lead', 'default');
    expect(notice()).toBe('waitsWithoutAsking(B)');
    await settle(560);
    gone.delete(long('a'));
    await starts('a');
    expect(notice()).toBe('waitsWithoutAsking(A, B)');
    await ends('a');
    await ends('b');
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it('is named at once while its agent is still starting, also when only it was refused', async () => {
    await open('yolo', 'yolo', 'default');
    // A message has woken A. Its agent takes a second to come up, with the permission from before.
    gone.add(long('a'));
    busy.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      modes[long('lead')] = 'default';
      throw refused(400);
    });
    await choose('lead', 'default');
    expect(results).toEqual([false]);
    expect(notice()).toBe('waitsWithoutAsking(A)');
    gone.delete(long('a'));
    await starts('a');
    expect(notice()).toBe('waitsWithoutAsking(A)');
    await ends('a');
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it('is compared again when nothing of it can be read for a moment', async () => {
    await open('default', 'default', 'default');
    gone.add(long('a'));
    modes[long('a')] = 'yolo';
    const get = bridge.replies.get('conversation.get')!;
    bridge.replies.set('conversation.get', () => {
      throw refused(500);
    });
    await starts('a');
    bridge.replies.set('conversation.get', get);
    gone.delete(long('a'));
    await settle(1100);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });

  it('is compared again when its agent cannot be read yet at the start of the turn', async () => {
    await open('default', 'default', 'default');
    gone.add(long('a'));
    modes[long('a')] = 'yolo';
    await starts('a');
    expect(notice()).toBeNull();
    gone.delete(long('a'));
    await settle(1100);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });

  it('is named while its agent is starting again, although it was last seen asking', async () => {
    await open('yolo', 'default', 'yolo');
    // Another device has let it run without asking since, and nothing was heard of that.
    gone.add(long('a'));
    busy.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      Object.assign(modes, { [long('lead')]: 'default', [long('b')]: 'default' });
      throw refused(400);
    });
    await choose('lead', 'default');
    expect(notice()).toBe('waitsWithoutAsking(A)');
  });

  it('is no failure while it has no agent and nothing to do: its next agent starts with the choice', async () => {
    await open('yolo', 'yolo', 'default');
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      modes[long('lead')] = 'default';
      throw refused(400);
    });
    await choose('lead', 'default');
    expect(results).toEqual([true]);
    expect(notice()).toBeNull();
  });

  it('keeps a permission that somebody gives it on purpose after it has followed', async () => {
    await open('yolo', 'yolo', 'default');
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      modes[long('lead')] = 'default';
      throw refused(400);
    });
    await choose('lead', 'default');
    gone.delete(long('a'));
    modes[long('a')] = 'default';
    await starts('a');
    await ends('a');
    // Later, on another device.
    modes[long('a')] = 'yolo';
    await starts('a');
    await ends('a');
    expect(real()).toBe('default yolo default');
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });

  it('is named after another device has switched there and back, and the box of the leader is kept right', async () => {
    await open('default', 'default', 'default');
    // A phone lets the Team run without asking.
    Object.assign(modes, { [long('lead')]: 'yolo', [long('a')]: 'yolo', [long('b')]: 'yolo' });
    await starts('a');
    expect(notice()).toBeNull();
    expect(screen.getByTestId('lead-shows')).toHaveTextContent('yolo');
    // It goes back while A works, which A does not follow.
    Object.assign(modes, { [long('lead')]: 'default', [long('b')]: 'default' });
    await starts('a');
    await settle(560);
    expect(screen.getByTestId('lead-shows')).toHaveTextContent('default');
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });
});

describe('a raise that is not at the end of the refused turn', () => {
  const reconnect = async () => {
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
  };

  it('is only offered after a lost connection, because somebody can have made the member ask since', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    expect(notice()).toBe('waitsAsking(A)');
    // The end of the turn is not heard.
    busy.delete(long('a'));
    await reconnect();
    expect(notice()).toBe('asks(A)apply()');
    await starts('a');
    await ends('a');
    expect(real()).toBe('yolo default yolo');
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(real()).toBe('yolo yolo yolo');
    expect(notice()).toBeNull();
  });

  it('is not made for a member that had no agent and has been made to ask while nothing was heard', async () => {
    await open('default', 'default', 'yolo');
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      modes[long('lead')] = 'yolo';
      throw refused(400);
    });
    await choose('lead', 'yolo');
    expect(results).toEqual([true]);
    gone.delete(long('a'));
    await reconnect();
    await starts('a');
    await ends('a');
    expect(real()).toBe('yolo default yolo');
    expect(notice()).toBeNull();
  });

  it('is offered when the turn has failed, and the next agent asks', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    gone.add(long('a'));
    await ends('a');
    expect(notice()).toBeNull();
    gone.delete(long('a'));
    await starts('a');
    expect(notice()).toBe('asks(A)apply()');
    await ends('a');
    expect(real()).toBe('yolo default yolo');
  });

  it('is not made for a member that was to ask', async () => {
    await open('yolo', 'yolo', 'yolo');
    busy.add(long('a'));
    await choose('lead', 'default');
    // Other devices let the leader run without asking again, and make A ask.
    Object.assign(modes, { [long('lead')]: 'yolo', [long('a')]: 'default' });
    await ends('a');
    expect(real()).toBe('yolo default default');
    expect(notice()).toBeNull();
  });
});

describe('when the leader cannot be asked', () => {
  it('lets the button make a member ask, because the leader was last seen asking', async () => {
    await open('default', 'yolo', 'default');
    await settle(560);
    gone.add(long('lead'));
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it('does not raise a member, and says that it still asks', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    gone.add(long('lead'));
    await ends('a');
    expect(given()).toEqual(['lead=yolo']);
    expect(real()).toBe('yolo default yolo');
    expect(notice()).toBe('asks(A)apply()');
    // It had nothing to do in the meantime, so somebody can have made it ask on purpose. It is not raised later either.
    gone.delete(long('lead'));
    await starts('a');
    await ends('a');
    expect(given()).toEqual(['lead=yolo']);
  });

  it('takes a raise back that it cannot confirm', async () => {
    await open('default', 'default', 'default');
    busy.add(long('a'));
    await choose('lead', 'yolo');
    const set = bridge.replies.get(SET)!;
    bridge.replies.set(SET, (request: never) => {
      gone.add(long('lead'));
      return set(request);
    });
    await ends('a');
    expect(given().filter((step) => step.startsWith('a'))).toEqual(['a=yolo', 'a=default']);
    expect(notice()).toBe('asks(A)apply()');
  });
});

describe('a leader that another device has changed', () => {
  it('has each member named in time, also when one is found before the other', async () => {
    await open('yolo', 'yolo', 'yolo');
    modes[long('lead')] = 'default';
    // Its box finds out at the next turn.
    await act(async () =>
      bridge.emit('acpConversation.responseStream', { type: 'start', conversation_id: long('lead') })
    );
    await settle(300);
    expect(notice()).toBeNull();
    await starts('a');
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    await settle(260);
    expect(notice()).toBe('runsWithoutAsking(A, B)apply()');
  });
});

describe('a comparison that a failed choice has interrupted', () => {
  it('is done again until it is settled', async () => {
    await open('yolo', 'yolo', 'default');
    const get = bridge.replies.get(GET)!;
    const held: (() => void)[] = [];
    bridge.replies.set(GET, (request: never) => {
      const answer = get(request);
      const isMember = (request as { conversation_id: string }).conversation_id === long('a');
      return isMember ? new Promise((resolve) => held.push(() => resolve(answer))) : answer;
    });
    modes[long('lead')] = 'default';
    await act(async () =>
      bridge.emit('acpConversation.responseStream', { type: 'start', conversation_id: long('lead') })
    );
    await settle(520);
    expect(held).toHaveLength(1);
    // While A is asked, the Host stops answering, and a choice for the leader fails.
    const fails = () => {
      throw refused(500);
    };
    bridge.replies.set(GET, fails);
    bridge.replies.set(SWITCH, fails);
    await choose('lead', 'default');
    expect(results).toEqual([expect.any(BackendHttpError)]);
    held[0]();
    await settle();
    expect(notice()).toBeNull();
    await settle(520);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });
});

describe('a window that was hidden', () => {
  it('names a member when the choice is the one that the box of the leader shows already', async () => {
    await open('default', 'default', 'default');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    Object.assign(modes, { [long('lead')]: 'yolo', [long('a')]: 'yolo', [long('b')]: 'yolo' });
    await starts('a');
    expect(screen.getByTestId('lead-shows')).toHaveTextContent('default');
    await choose('lead', 'default');
    visibility.mockRestore();
    expect(real()).toBe('default yolo default');
    expect(notice()).toBe('waitsWithoutAsking(A)');
  });

  it('names a member at once when it is seen again, although the box of the leader shows what it did before', async () => {
    await open('default', 'default', 'default');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    // A phone lets the Team run without asking, A begins to work, and the phone goes back.
    Object.assign(modes, { [long('lead')]: 'yolo', [long('a')]: 'yolo', [long('b')]: 'yolo' });
    await starts('a');
    Object.assign(modes, { [long('lead')]: 'default', [long('b')]: 'default' });
    visibility.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await settle();
    visibility.mockRestore();
    expect(screen.getByTestId('lead-shows')).toHaveTextContent('default');
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });
});

describe('a Team page that is opened again', () => {
  it('names a member that does not ask while the leader does, from what the agents have', async () => {
    await open('default', 'yolo', 'default');
    await settle(560);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    // Somebody may have wanted it, so it is not changed without a press.
    await ends('a');
    expect(real()).toBe('default yolo default');
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it('names it as soon as the leader can be asked', async () => {
    gone.add(long('lead'));
    await open('default', 'yolo', 'default');
    expect(notice()).toBeNull();
    gone.delete(long('lead'));
    await settle(1100);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
  });

  it('applies it at the end of the turn when the button is pressed while the member works', async () => {
    await open('default', 'yolo', 'default');
    busy.add(long('a'));
    await settle(560);
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(notice()).toBe('waitsWithoutAsking(A)');
    await ends('a');
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it.each<[string, Mode, Mode, () => void]>([
    ['a member that asks although the leader does not', 'yolo', 'default', () => {}],
    ['a member that runs without asking like the leader', 'yolo', 'yolo', () => {}],
    ['a member without an agent', 'default', 'yolo', () => gone.add(long('a'))],
  ])('does not name %s', async (_which, lead, a, arrange) => {
    arrange();
    await open(lead, a, lead);
    await settle(560);
    expect(notice()).toBeNull();
  });

  it('names a member that somebody lets run without asking on purpose, for as long as it is so', async () => {
    await open('default', 'default', 'default');
    await choose('a', 'yolo');
    await settle(560);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    await choose('a', 'default');
    expect(notice()).toBeNull();
  });
});

describe('a Team page that is closed while a member works', () => {
  const directions: [Mode, Mode, string][] = [
    ['yolo', 'default', 'waitsWithoutAsking(A)'],
    ['default', 'yolo', 'waitsAsking(A)'],
  ];
  /** A works, and the choice for the leader is refused for it. */
  const chooseWhileWorking = async (before: Mode, after: Mode) => {
    await open(before, before, before);
    busy.add(long('a'));
    await choose('lead', after);
    expect(real()).toBe(`${after} ${before} ${after}`);
  };
  const givenTo = (id: string) => given().filter((step) => step.startsWith(`${id}=`));

  it.each(directions)('gives it the choice at the end of the turn: from %s to %s', async (before, after) => {
    await chooseWhileWorking(before, after);
    await show();
    await ends('a');
    expect(real()).toBe(`${after} ${after} ${after}`);
    expect(givenTo('a')).toEqual([`a=${after}`]);
    await show(teamPage());
    expect(notice()).toBeNull();
    expect(screen.getByTestId('a-shows')).toHaveTextContent(after);
  });

  it.each(directions)('waits on when it is opened before the end: from %s to %s', async (before, after, text) => {
    await chooseWhileWorking(before, after);
    await show();
    await show(teamPage());
    expect(notice()).toBe(text);
    await ends('a');
    expect(real()).toBe(`${after} ${after} ${after}`);
    expect(givenTo('a')).toEqual([`a=${after}`]);
    expect(notice()).toBeNull();
  });

  it('makes a member ask whose end of the turn nobody has heard', async () => {
    await chooseWhileWorking('yolo', 'default');
    busy.delete(long('a'));
    await show();
    expect(real()).toBe('default default default');

    await show(teamPage());
    await choose('lead', 'yolo');
    busy.add(long('a'));
    await choose('lead', 'default');
    await show();
    busy.delete(long('a'));
    await show(teamPage());
    expect(real()).toBe('default default default');
    expect(notice()).toBeNull();
  });

  it.each([
    ['left', false],
    ['opened again', true],
  ])('only offers a raise when nobody has heard the end of the turn and the page is %s', async (_when, isClosed) => {
    await chooseWhileWorking('default', 'yolo');
    if (isClosed) await show();
    // No events arrive. A is done, and another device has made it ask on purpose since.
    busy.delete(long('a'));
    await show(isClosed ? teamPage() : undefined);
    await show(teamPage());
    expect(notice()).toBe('asks(A)apply()');
    await starts('a');
    await ends('a');
    expect(givenTo('a')).toEqual([]);
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    expect(real()).toBe('yolo yolo yolo');
  });

  it.each(directions)('keeps a choice that was still on its way: from %s to %s', async (before, after) => {
    await open(before, before, before);
    busy.add(long('a'));
    const answer = bridge.replies.get(SWITCH)!;
    let land = () => {};
    bridge.replies.set(SWITCH, async (request: never) => {
      await new Promise<void>((resolve) => (land = resolve));
      return answer(request);
    });
    await choose('lead', after);
    await show();
    land();
    await settle();
    expect(real()).toBe(`${after} ${before} ${after}`);
    await ends('a');
    expect(real()).toBe(`${after} ${after} ${after}`);
  });

  it('tries again when the next turn has begun at once', async () => {
    await chooseWhileWorking('yolo', 'default');
    await show();
    await act(async () => bridge.emit('conversation.turnCompleted', { session_id: long('a') }));
    await settle();
    expect(real()).toBe('default yolo default');
    await ends('a');
    expect(real()).toBe('default default default');
  });

  it('makes it ask also when the leader has no agent then', async () => {
    await chooseWhileWorking('yolo', 'default');
    await show();
    gone.add(long('lead'));
    await ends('a');
    expect(modes[long('a')]).toBe('default');
  });

  it('changes nothing any more afterwards', async () => {
    await chooseWhileWorking('yolo', 'default');
    await show();
    await ends('a');
    // Later, on another device.
    modes[long('a')] = 'yolo';
    const before = bridge.asked(GET).length;
    await starts('a');
    await ends('a');
    expect(real()).toBe('default yolo default');
    expect(bridge.asked(GET)).toHaveLength(before);
  });

  it('leaves a member alone that was only different, and asks the agents when it is opened again', async () => {
    await open('default', 'yolo', 'default');
    await settle(560);
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    await show();
    await starts('a');
    await ends('a');
    expect(real()).toBe('default yolo default');
    // Another device makes it ask. The page must not say from memory that it does not.
    modes[long('a')] = 'default';
    view.rerender(<App page={teamPage()} />);
    expect(notice()).toBeNull();
    await settle(560);
    expect(notice()).toBeNull();
  });

  it('watches a member whose turn has failed, because its next agent can start with its own permission', async () => {
    await open('default', 'yolo', 'default');
    await starts('a');
    expect(notice()).toBe('runsWithoutAsking(A)apply()');
    fireEvent.click(screen.getByTestId('team-follow-apply'));
    await settle();
    await show();
    gone.add(long('a'));
    await ends('a');
    gone.delete(long('a'));
    await starts('a');
    await ends('a');
    expect(real()).toBe('default default default');
  });

  it.each<[Mode, Mode, string | null]>([
    ['yolo', 'default', null],
    ['default', 'yolo', 'asks(A)apply()'],
  ])('watches a member that had no agent at the choice: from %s to %s', async (before, after, text) => {
    await open(before, before, before);
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      Object.assign(modes, { [long('lead')]: after, [long('b')]: after });
      throw refused(400);
    });
    await choose('lead', after);
    await show();
    // It comes up with what it had before.
    gone.delete(long('a'));
    await starts('a');
    await ends('a');
    // It is only made to ask by itself.
    expect(modes[long('a')]).toBe('default');
    await show(teamPage());
    expect(notice()).toBe(text);
  });

  it('lets go of a member that had no agent as soon as it is seen to follow', async () => {
    await open('yolo', 'yolo', 'yolo');
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      Object.assign(modes, { [long('lead')]: 'default', [long('a')]: 'default', [long('b')]: 'default' });
      throw refused(400);
    });
    await choose('lead', 'default');
    expect(results).toEqual([true]);
    await show();
    gone.delete(long('a'));
    await starts('a');
    const before = bridge.asked(GET).length;
    await ends('a');
    await starts('a');
    expect(bridge.asked(GET)).toHaveLength(before);
    expect(real()).toBe('default default default');
  });

  it('follows a later choice, on the page that is opened again or on another device', async () => {
    await chooseWhileWorking('default', 'yolo');
    await show();
    await show(teamPage());
    await choose('lead', 'default');
    await show();
    await ends('a');
    expect(real()).toBe('default default default');

    busy.add(long('a'));
    await show(teamPage());
    await choose('lead', 'yolo');
    await show();
    modes[long('lead')] = 'default';
    await ends('a');
    expect(real()).toBe('default default yolo');
    expect(givenTo('a')).toEqual([]);
  });

  it('lets a new choice wait for an attempt that began without the page', async () => {
    await chooseWhileWorking('default', 'yolo');
    await show();
    const set = bridge.replies.get(SET)!;
    let land = () => {};
    bridge.replies.set(SET, async (request: never) => {
      if ((request as { conversation_id: string }).conversation_id === long('a'))
        await new Promise<void>((resolve) => (land = resolve));
      return set(request);
    });
    await ends('a');
    await show(teamPage());
    await choose('lead', 'default');
    expect(bridge.asked(SWITCH)).toHaveLength(1);
    land();
    await settle();
    land();
    await settle();
    expect(bridge.asked(SWITCH)).toHaveLength(2);
    expect(real()).toBe('default default default');
  });

  it.each<[Mode, Mode, string, string | null]>([
    ['yolo', 'default', 'default default default', null],
    // Somebody can have made it ask on purpose while nothing was heard.
    ['default', 'yolo', 'yolo default yolo', 'asks(A)apply()'],
  ])('only makes it ask by itself after a lost connection: from %s to %s', async (before, after, result, text) => {
    await chooseWhileWorking(before, after);
    await show();
    busy.delete(long('a'));
    await act(async () => bridge.emit('realtime.reconnected'));
    await settle();
    await starts('a');
    await ends('a');
    expect(real()).toBe(result);
    await show(teamPage());
    expect(notice()).toBe(text);
  });

  const focus = async () => {
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();
  };

  it.each(directions)('lets go of a Team that is deleted: from %s to %s', async (before, after) => {
    await chooseWhileWorking(before, after);
    await show();
    const isGone = () => {
      throw refused(404, 'NOT_FOUND');
    };
    bridge.replies.set(GET, isGone);
    bridge.replies.set('conversation.get', isGone);
    await focus();
    await focus();
    const asked = bridge.asked(GET).length;
    await focus();
    await settle(1100);
    expect(bridge.asked(GET)).toHaveLength(asked);
    expect(givenTo('a')).toEqual([]);
  });

  it('goes on watching a member that cannot be read for a moment', async () => {
    await open('yolo', 'yolo', 'yolo');
    gone.add(long('a'));
    bridge.replies.set(SWITCH, () => {
      Object.assign(modes, { [long('lead')]: 'default', [long('b')]: 'default' });
      throw refused(400);
    });
    await choose('lead', 'default');
    await show();
    const get = bridge.replies.get('conversation.get')!;
    bridge.replies.set('conversation.get', () => {
      throw refused(500);
    });
    await focus();
    bridge.replies.set('conversation.get', get);
    gone.delete(long('a'));
    await starts('a');
    await ends('a');
    expect(real()).toBe('default default default');
  });

  it('forgets it when the user signs out', async () => {
    await chooseWhileWorking('yolo', 'default');
    await show();
    // The layout goes, and comes back for whoever signs in next.
    view.rerender(<p />);
    const before = bridge.asked(GET).length;
    await ends('a');
    await show();
    await starts('a');
    await ends('a');
    expect(bridge.asked(GET)).toHaveLength(before);
    expect(real()).toBe('default yolo default');
  });

  it.each([
    ['the agents are asked', GET],
    ['it is asked whether the member works', 'conversation.get'],
  ])('begins no change any more when the user signs out while %s', async (_what, path) => {
    await chooseWhileWorking('yolo', 'default');
    await show();
    const answer = bridge.replies.get(path)!;
    const held: (() => void)[] = [];
    bridge.replies.set(path, async (request: never) => {
      await new Promise<void>((resolve) => held.push(resolve));
      return answer(request);
    });
    if (path === GET) await ends('a');
    else {
      busy.delete(long('a'));
      await focus();
    }
    expect(held.length).toBeGreaterThan(0);
    view.rerender(<p />);
    for (let round = 0; round < 6; round += 1) {
      held.splice(0).forEach((release) => release());
      await settle();
    }
    expect(real()).toBe('default yolo default');
    expect(givenTo('a')).toEqual([]);
  });

  it('passes no choice on any more when the user signs out before', async () => {
    await chooseWhileWorking('default', 'yolo');
    const set = bridge.replies.get(SET)!;
    const held: (() => void)[] = [];
    bridge.replies.set(SET, async (request: never) => {
      await new Promise<void>((resolve) => held.push(resolve));
      return set(request);
    });
    // A is given the former choice, and the leader has not got the new one yet.
    await ends('a');
    await choose('lead', 'default');
    expect(held).toHaveLength(2);
    // The leader gets it, so it waits for A. Then the user signs out.
    held.pop()!();
    await settle();
    view.rerender(<p />);
    for (let round = 0; round < 4; round += 1) {
      held.splice(0).forEach((release) => release());
      await settle();
    }
    expect(bridge.asked(SWITCH)).toHaveLength(1);
  });

  it('passes no choice on any more that the leader got only after the user signed out', async () => {
    await open('yolo', 'yolo', 'yolo');
    const set = bridge.replies.get(SET)!;
    let land = () => {};
    bridge.replies.set(SET, async (request: never) => {
      await new Promise<void>((resolve) => (land = resolve));
      return set(request);
    });
    await choose('lead', 'default');
    view.rerender(<p />);
    land();
    await settle();
    expect(bridge.asked(SWITCH)).toEqual([]);
  });

  it('keeps two Teams apart', async () => {
    const other = () => <Page key='other' team_id='other' ids={['boss', 'c'].map(long)} />;
    await chooseWhileWorking('yolo', 'default');
    await show(other());
    Object.assign(modes, { [long('boss')]: 'default', [long('c')]: 'default' });
    bridge.replies.set(SWITCH, () => {
      modes[long('boss')] = 'yolo';
      throw refused(400);
    });
    busy.add(long('c'));
    await show();
    await show(other());
    await choose('boss', 'yolo');
    await show();
    await ends('a');
    expect(real()).toBe('default default default');
    expect(modes[long('c')]).toBe('default');
    await ends('c');
    expect([modes[long('boss')], modes[long('c')]]).toEqual(['yolo', 'yolo']);
    expect(bridge.asked(SET).slice(-2)).toMatchObject([{ team_id: 'team' }, { team_id: 'other' }]);
  });
});
