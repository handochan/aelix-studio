/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** The real composer, with its draft, runtime view, Draft box and first message, on a small imitation of the Host. */

import { Message } from '@arco-design/web-react';
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import type { TConversationRuntimeSummary } from '@/common/config/storage';
import { projectFileRef, uploadFileRef, type ChatFileRef } from '@/common/types/chatFile';

const { bridge, composer } = vi.hoisted(() => {
  function channel<T>() {
    const listeners = new Set<(event: T) => void>();
    return {
      on: (listener: (event: T) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      emit: (event: T) => listeners.forEach((listener) => listener(event)),
    };
  }
  return {
    bridge: {
      stream: channel<IResponseMessage>(),
      turnCompleted: channel<{ session_id: string; turn_id: string; runtime: TConversationRuntimeSummary }>(),
      send: vi.fn(),
      stop: vi.fn(),
    },
    composer: {
      conversationId: '',
      runtime: {} as TConversationRuntimeSummary,
      route: 'ordinary',
      drop: (_files: { name: string; path: string }[]): void => {},
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    application: { writeRendererLog: { invoke: async () => {} } },
    acpConversation: { responseStream: bridge.stream, sendMessage: { invoke: bridge.send } },
    conversation: {
      get: { invoke: async () => ({ id: composer.conversationId, runtime: composer.runtime }) },
      stop: { invoke: bridge.stop },
      turnCompleted: bridge.turnCompleted,
      listChanged: { on: () => () => {} },
    },
    database: {
      getConversationMessages: {
        invoke: async () => ({ items: [{ type: 'text', position: 'right', content: { content: 'A question' } }] }),
      },
    },
    fs: {
      listAvailableSkills: { invoke: async () => [] },
      listWorkspaceFiles: { invoke: async () => [] },
    },
  },
}));

vi.mock('@/renderer/pages/conversation/runtime/RunningInput', () => ({
  RunningInputModeSwitch: () => null,
  RunningInputNotices: () => null,
  RunningInputStack: () => null,
  useRunningImagePaths: () => ({ remember: () => {}, available: false }),
  // Discovery has offered the relay, as in every chat with the built-in Aelix.
  useRunningInput: ({ enabled, host }: { enabled: boolean; host: string }) => ({
    available: enabled && host === 'busy',
    handlesSubmit: enabled,
    modes: ['steer'],
    mode: 'steer',
    notices: [],
    images: { modes: [], receipts: [] },
    submit: async () => composer.route,
    beginStop: () => () => {},
  }),
}));
vi.mock('@/renderer/pages/conversation/runtime/AelixSessionControls', () => ({
  useAelixSessionControls: () => ({}),
  AelixSessionPills: () => null,
}));
vi.mock('@/renderer/components/chat/CommandQueuePanel', () => ({
  default: ({ items, onSendNow }: { items: { id: string; input: string }[]; onSendNow: (item: object) => void }) =>
    items.map((item) => (
      <button key={item.id} type='button' onClick={() => onSendNow(item)}>
        {`send now: ${item.input}`}
      </button>
    )),
}));
vi.mock('@/renderer/components/chat/MobileActionSheet', () => ({
  default: () => null,
  useAttachEntry: () => ({ entries: [], hiddenFileInput: null }),
}));
vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/ThoughtDisplay', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/CrossSessionDisabledBanner', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/BtwOverlay', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/BtwOverlay/useBtwCommand', () => ({ useBtwCommand: () => ({}) }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FileAttachButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FilePreview', () => ({ default: ({ path }: { path: string }) => <i>{path}</i> }));
vi.mock('@/renderer/components/media/HorizontalFileList', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/renderer/components/media/UploadProgressBar', () => ({ default: () => null }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({
  classifyConfigSetError: () => 'unknown',
  useAcpConfigOptions: () => ({ mode: null, model: null, thoughtLevel: null, reload: async () => {} }),
}));
vi.mock('@/renderer/hooks/agent/useAcpModelInfo', () => ({ useAcpModelInfo: () => ({ model_info: null }) }));
vi.mock('@/renderer/hooks/chat/useAutoTitle', () => ({ useAutoTitle: () => ({ checkAndUpdateTitle: () => {} }) }));
vi.mock('@/renderer/hooks/chat/useCrossSessionMessageEnabled', () => ({
  useCrossSessionMessageEnabled: () => ({ enabled: true }),
}));
vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({ useInputFocusRing: () => ({}) }));
vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({ conversation_id: composer.conversationId, type: 'acp' }),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/hooks/file/useAbortUploadsOnConversationChange', () => ({
  useAbortUploadsOnConversationChange: () => {},
}));
vi.mock('@/renderer/hooks/file/useConversationExport', () => ({ useConversationExport: () => ({}) }));
vi.mock('@/renderer/hooks/file/useDragUpload', () => ({
  useDragUpload: ({ onFilesAdded }: { onFilesAdded: typeof composer.drop }) => {
    composer.drop = onFilesAdded;
    return { dragHandlers: {} };
  },
}));
vi.mock('@/renderer/hooks/file/useOpenFileSelector', () => ({ useOpenFileSelector: () => ({}) }));
vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: () => ({ onPaste: () => {}, onFocus: () => {} }),
}));
vi.mock('@/renderer/hooks/file/useUploadState', () => ({ useUploadState: () => ({ isUploading: false }) }));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useMessageList: () => [],
  useAddOrUpdateMessage: () => () => {},
}));
vi.mock('@/renderer/pages/conversation/explorer/search/useProjectMentionSearch', () => ({
  useProjectMentionSearch: () => ({ active: false, items: [], loading: false, peNames: {} }),
}));
vi.mock('@/renderer/pages/conversation/Preview', () => {
  const preview = {
    setSendBoxHandler: () => {},
    domSnippets: [],
    removeDomSnippet: () => {},
    clearDomSnippets: () => {},
  };
  return { usePreviewContext: () => preview };
});

import AcpSendBox from '@/renderer/pages/conversation/platforms/acp/AcpSendBox';
import type { UseAcpMessageReturn } from '@/renderer/pages/conversation/platforms/acp/useAcpMessage';
import { emitter } from '@/renderer/utils/emitter';

const IDLE: TConversationRuntimeSummary = {
  state: 'idle',
  can_send_message: true,
  has_task: true,
  is_processing: false,
  pending_confirmations: 0,
  turn_id: null,
};
const BACK = 'acp.sendbox.stoppedReturned';
const NOT_BACK = 'acp.sendbox.stoppedNotReturned';
const NOTES: ChatFileRef = projectFileRef('project-1', 'docs/notes.md');
const messageState = { setAiProcessing: () => {}, resetState: () => {}, slashCommands: [] };
let count = 0;

// Send waits for one second after a message has come back.
configure({ asyncUtilTimeout: 5_000 });

const Chat = (props: Partial<React.ComponentProps<typeof AcpSendBox>>) => (
  <AcpSendBox
    conversation_id={composer.conversationId}
    backend='aelix'
    messageState={messageState as unknown as UseAcpMessageReturn}
    {...props}
  />
);

const box = () => screen.getByTestId<HTMLTextAreaElement>('sendbox-input');
const sendButton = () => screen.getByTestId('sendbox-send-btn');
const stopButton = () => document.querySelector<HTMLButtonElement>('.sendbox-stop-button');
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const notices = () => vi.mocked(Message.info).mock.calls.map(([notice]) => notice);
const run = (turn_id: string) => {
  composer.runtime = { ...IDLE, state: 'running', can_send_message: false, is_processing: true, turn_id };
  return composer.runtime;
};

async function open(props?: Parameters<typeof Chat>[0]) {
  const view = render(<Chat {...props} />);
  await act(async () => {});
  return view;
}

async function clickSend() {
  await waitFor(() => expect(sendButton()).toBeEnabled());
  await act(async () => fireEvent.click(sendButton()));
}

async function ask(text = 'What is X?') {
  type(text);
  await clickSend();
}

async function clickStop() {
  await waitFor(() => expect(stopButton()).toBeEnabled());
  await act(async () => fireEvent.click(stopButton()!));
}

/** What the agent sends for the running turn. */
async function stream(message: string, data: unknown = {}, turn_id = composer.runtime.turn_id ?? '') {
  const { conversationId: conversation_id } = composer;
  await act(async () => bridge.stream.emit({ type: message, data, msg_id: 'answer', turn_id, conversation_id }));
}
const toolFrame = (session_update: string, tool_call_id: string, _meta?: object) =>
  stream('acp_tool_call', { update: { session_update, tool_call_id }, ...(_meta && { _meta }) });
const callTool = () => toolFrame('tool_call', 'call-1');

async function endTurn(runtime = IDLE) {
  const turn_id = composer.runtime.turn_id ?? '';
  await stream('finish');
  composer.runtime = runtime;
  await act(async () => bridge.turnCompleted.emit({ session_id: composer.conversationId, turn_id, runtime }));
}

/** The Host starts a turn that the message box did not send, such as a scheduled task. */
async function startOtherTurn() {
  await endTurn({ ...IDLE, state: 'running', can_send_message: false, is_processing: true, turn_id: 'scheduled-turn' });
}

async function stopAndEnd() {
  await clickStop();
  await endTurn();
}

async function mention(name: string) {
  await act(async () => emitter.emit('sendbox.mention.session', { id: `id-${name}`, name }, composer.conversationId));
}

async function attach(ref: ChatFileRef, path: string) {
  const item = { path, name: path, isFile: true, chatRef: ref };
  await act(async () => emitter.emit('acp.selected.file.append', [item], composer.conversationId));
}

describe('a message whose answer the user stops', () => {
  beforeEach(() => {
    count += 1;
    composer.conversationId = `conversation-${count}`;
    composer.runtime = IDLE;
    composer.route = 'ordinary';
    let turns = 0;
    bridge.send.mockReset().mockImplementation(async () => {
      turns += 1;
      const turn_id = `turn-${turns}`;
      return { turn_id, msg_id: `message-${turns}`, runtime: run(turn_id) };
    });
    bridge.stop.mockReset().mockImplementation(async ({ turn_id }: { turn_id: string }) => {
      if (composer.runtime.turn_id === turn_id) composer.runtime = { ...composer.runtime, state: 'cancelling' };
      return { runtime: composer.runtime };
    });
    vi.spyOn(Message, 'info').mockImplementation(() => () => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  // The first test, because the window listens for tool calls from the first composer on.
  it('stays out of the box when its tool call overtakes the reply that names the turn', async () => {
    let reply!: () => void;
    const accepted = { turn_id: 'turn-1', msg_id: 'message-1', runtime: run('turn-1') };
    bridge.send.mockImplementation(() => new Promise((resolve) => (reply = () => resolve(accepted))));
    composer.runtime = IDLE;
    await open();
    await ask();
    run('turn-1');
    await callTool();
    await act(async () => reply());
    await stopAndEnd();
    expect(box()).toHaveValue('');
    expect(notices()).toEqual([]);
  });

  it.each([
    ['before the first word', undefined],
    ['while the agent thinks', 'thinking'],
    ['while the answer is written', 'content'],
  ])('is back in the message box when Stop comes %s', async (_when, message) => {
    await open();
    await ask();
    expect(box()).toHaveValue('');
    if (message) await stream(message, 'It is');
    await stopAndEnd();
    expect(box()).toHaveValue('What is X?');
    expect(notices()).toEqual([BACK]);
  });

  it('comes back when the turn has ended, and is not sent by itself', async () => {
    await open();
    await ask();
    await clickStop();
    expect(box()).toHaveValue('');
    await endTurn();
    expect(box()).toHaveValue('What is X?');
    expect(bridge.send).toHaveBeenCalledTimes(1);
  });

  it('comes back in a new chat, whose first message the home page wrote', async () => {
    const files = [uploadFileRef('/uploads/photo.png'), NOTES];
    sessionStorage.setItem(
      `acp_initial_message_${composer.conversationId}`,
      JSON.stringify({ input: 'Describe this', files })
    );
    await open();
    expect(bridge.send).toHaveBeenCalledTimes(1);
    await stopAndEnd();
    expect(box()).toHaveValue('Describe this');
    expect(screen.getByText('/uploads/photo.png')).toBeInTheDocument();
    expect(screen.getByText('notes.md')).toBeInTheDocument();
  });

  it('brings its files and references, so that it can be sent again as it was', async () => {
    await open();
    await attach(NOTES, 'docs/notes.md');
    type('Compare @docs/notes.md with ');
    await mention('Budget');
    await clickSend();
    const sent = { input: expect.stringContaining('@@Budget'), files: [NOTES], sessions: [{ id: 'id-Budget' }] };
    expect(bridge.send).toHaveBeenLastCalledWith(expect.objectContaining(sent));
    expect(box()).toHaveValue('');

    await stopAndEnd();
    await clickSend();
    expect(bridge.send).toHaveBeenCalledTimes(2);
    expect(bridge.send).toHaveBeenLastCalledWith(expect.objectContaining(sent));
  });

  it.each([
    ['text', () => type('No, I meant Y')],
    ['a project file', () => attach(NOTES, 'docs/notes.md')],
    ['an upload', async () => act(async () => composer.drop([{ name: 'photo.png', path: '/uploads/photo.png' }]))],
  ])('leaves the box alone when it already has %s, and says that the message is lost', async (_what, prepare) => {
    await open();
    await ask();
    await clickStop();
    await prepare();
    const { value } = box();
    await endTurn();
    expect(box()).toHaveValue(value);
    expect(notices()).toEqual([NOT_BACK]);
    if (value) expect(sendButton()).toBeEnabled();
  });

  it('comes back once when Stop is pressed twice', async () => {
    await open();
    await ask();
    await clickStop();
    await clickStop();
    expect(bridge.stop).toHaveBeenCalledTimes(2);
    await endTurn();
    expect(box()).toHaveValue('What is X?');

    type('');
    await startOtherTurn();
    await stopAndEnd();
    expect(box()).toHaveValue('');
    expect(notices()).toEqual([BACK]);
  });

  it('is not sent again by a second click, for which Send has just taken the place of Stop', async () => {
    await open();
    await ask();
    await stopAndEnd();
    expect(sendButton()).toBeDisabled();
    fireEvent.click(sendButton());
    expect(bridge.send).toHaveBeenCalledTimes(1);
    await clickSend();
    expect(bridge.send).toHaveBeenCalledTimes(2);
  });

  it('comes back when the turn ends before the reply to Stop arrives', async () => {
    let reply!: (value: { runtime: TConversationRuntimeSummary }) => void;
    bridge.stop.mockImplementation(() => new Promise((resolve) => (reply = resolve)));
    await open();
    await ask();
    const cancelling = { ...composer.runtime, state: 'cancelling' as const };
    await stopAndEnd();
    expect(box()).toHaveValue('');
    await act(async () => reply({ runtime: cancelling }));
    expect(box()).toHaveValue('What is X?');
  });

  describe('stays out of the box, because the agent keeps it', () => {
    it.each([
      ['a tool was used before Stop', async () => (await callTool(), await stopAndEnd())],
      ['a tool was called after the click', async () => (await clickStop(), await callTool(), await endTurn())],
      ['the turn ended without a Stop', endTurn],
      [
        'the turn had ended before Stop reached the Host',
        async () => {
          await waitFor(() => expect(stopButton()).toBeEnabled());
          composer.runtime = IDLE;
          await clickStop();
        },
      ],
    ])('when %s', async (_why, happen) => {
      await open();
      await ask();
      await happen();
      expect(stopButton()).toBeNull();
      expect(box()).toHaveValue('');
      expect(notices()).toEqual([]);
    });

    it('when the Host could not stop the turn', async () => {
      bridge.stop.mockRejectedValue(new Error('offline'));
      await open();
      await ask();
      await stopAndEnd();
      expect(box()).toHaveValue('');
      expect(notices()).toEqual([]);
    });

    it('when a tool was used while the chat was closed', async () => {
      const view = await open();
      await ask();
      view.unmount();
      await callTool();
      await open();
      await stopAndEnd();
      expect(box()).toHaveValue('');
    });
  });

  it('comes back although the turn before it has used a tool', async () => {
    await open();
    await ask();
    await callTool();
    await endTurn();
    await ask('What is Y?');
    await stopAndEnd();
    expect(box()).toHaveValue('What is Y?');
    expect(notices()).toEqual([BACK]);
  });

  // The Host sends all of these with the ID of the running turn.
  describe('comes back although an earlier turn still has news', () => {
    const child = { 'aelix/child': { id: 'sub-a' } };
    it.each([
      [
        'the card of its delegated agent',
        'tool_call_update',
        'call-0',
        { 'aelix/subagents': { version: 1 }, ...child },
      ],
      ['a tool that the delegated agent calls', 'tool_call', 'sub-a:t9', { parentToolCallId: 'call-0', ...child }],
      ['a delegated agent with a card of its own', 'tool_call', 'aelix-child:sub-a', child],
      ['the late end of a tool', 'tool_call_update', 'call-0', undefined],
    ])('about %s', async (_what, session_update, tool_call_id, _meta) => {
      await open();
      await ask();
      await toolFrame(session_update, tool_call_id, _meta);
      await stopAndEnd();
      expect(box()).toHaveValue('What is X?');
      expect(notices()).toEqual([BACK]);
    });
  });

  it.each([
    ['overflow', 'running', 'tool_call', 'What is X?'],
    ['overflow', 'aborted', 'tool_call_update', 'What is X?'],
    ['overflow', 'completed', 'tool_call_update', ''],
    ['threshold', 'running', 'tool_call', ''],
  ])('treats an automatic compaction (%s, %s) as native does', async (reason, state, session_update, expected) => {
    await open();
    await ask();
    await toolFrame(session_update, 'compaction-1', { 'aelix/compaction': { reason, state } });
    await stopAndEnd();
    expect(box()).toHaveValue(expected);
  });

  it('is there when the user left the chat right after Stop and comes back', async () => {
    const view = await open();
    await ask();
    await clickStop();
    view.unmount();
    await endTurn();
    await open();
    expect(box()).toHaveValue('What is X?');
  });

  it('comes back without a Steer that was sent meanwhile, whose text stays in its own notice', async () => {
    await open();
    await ask();
    composer.route = 'sent';
    await ask('Shorter, please');
    expect(bridge.send).toHaveBeenCalledTimes(1);
    expect(box()).toHaveValue('');
    await stopAndEnd();
    expect(box()).toHaveValue('What is X?');
  });

  it('comes back each time when the corrected message is stopped, too', async () => {
    await open();
    await ask();
    await stopAndEnd();
    await ask('What is Y?');
    await stopAndEnd();
    expect(box()).toHaveValue('What is Y?');
    expect(notices()).toEqual([BACK, BACK]);
  });

  it('comes back when a message from the Draft box takes its place', async () => {
    await open();
    await ask();
    type('And Y?');
    await act(async () => fireEvent.click(screen.getByTestId('sendbox-add-to-draft-btn')));
    await waitFor(() => expect(stopButton()).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByText('send now: And Y?')));
    await endTurn();
    await waitFor(() => expect(bridge.send).toHaveBeenLastCalledWith(expect.objectContaining({ input: 'And Y?' })));
    expect(box()).toHaveValue('What is X?');
  });

  describe('is left alone', () => {
    it.each([
      ['with another agent', { backend: 'claude' }],
      ['in a Team', { teamSendMessage: async () => {} }],
    ])('%s', async (_where, props: Partial<React.ComponentProps<typeof AcpSendBox>>) => {
      await open(props);
      await ask();
      // A Team starts the turn itself.
      if (!composer.runtime.turn_id) {
        cleanup();
        run('turn-1');
        await open(props);
      }
      await stopAndEnd();
      expect(box()).toHaveValue('');
      expect(notices()).toEqual([]);
    });

    it('when the stopped turn belongs to a scheduled task', async () => {
      await open();
      await ask();
      await startOtherTurn();
      await stopAndEnd();
      expect(bridge.stop).toHaveBeenCalledWith(expect.objectContaining({ turn_id: 'scheduled-turn' }));
      expect(box()).toHaveValue('');
      expect(notices()).toEqual([]);
    });
  });
});
