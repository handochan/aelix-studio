/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

const { layoutState, previewState } = vi.hoisted(() => ({
  layoutState: { isMobile: false },
  previewState: { snippets: [] as { id: string; tag: string; html: string }[] },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      listAvailableSkills: { invoke: vi.fn().mockResolvedValue([]) },
      listWorkspaceFiles: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));

vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({
  useInputFocusRing: () => ({
    activeBorderColor: 'var(--color-primary-6)',
    inactiveBorderColor: 'var(--color-border-2)',
    activeShadow: 'none',
  }),
}));

vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({
    conversation_id: 'sendbox-active-focus-conversation',
    type: 'acp',
  }),
}));

vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({ isMobile: layoutState.isMobile }),
}));

vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({
    setSendBoxHandler: vi.fn(),
    domSnippets: previewState.snippets,
    removeDomSnippet: vi.fn(),
    clearDomSnippets: vi.fn(),
  }),
}));

vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useMessageList: () => [],
}));

vi.mock('@/renderer/hooks/file/useConversationExport', () => ({
  useConversationExport: () => ({
    isOpen: false,
    showMenu: false,
    step: 'menu',
    filename: '',
    pathPreview: '',
    menuItems: [],
    activeIndex: 0,
    loading: false,
    openExportFlow: vi.fn(),
    closeExportFlow: vi.fn(),
    handleKeyDown: vi.fn(),
    onSelectMenuItem: vi.fn(),
    setActiveIndex: vi.fn(),
    setFilename: vi.fn(),
    submitFilename: vi.fn(),
  }),
}));

vi.mock('@/renderer/components/chat/BtwOverlay/useBtwCommand', () => ({
  useBtwCommand: () => ({
    answer: '',
    question: '',
    isLoading: false,
    isOpen: false,
    ask: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

vi.mock('@/renderer/hooks/file/useDragUpload', () => ({
  useDragUpload: () => ({ isFileDragging: false, dragHandlers: {} }),
}));

vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: () => ({ onPaste: vi.fn(), onFocus: vi.fn() }),
}));

vi.mock('@/renderer/hooks/file/useUploadState', () => ({
  useUploadState: () => ({ isUploading: false }),
}));

vi.mock('@/renderer/hooks/file/useAbortUploadsOnConversationChange', () => ({
  useAbortUploadsOnConversationChange: vi.fn(),
}));

vi.mock('@/renderer/hooks/system/useLiveTranscriptInsertion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/renderer/hooks/system/useLiveTranscriptInsertion')>();
  return {
    ...actual,
    useLiveTranscriptInsertion: () => ({ handleLiveTranscript: vi.fn() }),
  };
});

vi.mock('@/renderer/components/chat/BtwOverlay', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/UploadProgressBar', () => ({ default: () => null }));

import SendBox, { type ComposerDraft } from '@/renderer/components/chat/SendBox';
import { emitter } from '@/renderer/utils/emitter';

const SendBoxHarness = ({
  active,
  onFocused,
  disabled,
  initialValue = '',
  onSend = vi.fn().mockResolvedValue(undefined),
  onAddToDraft,
  deferDraftClear,
  allowAttachmentOnlySend,
  hasPendingAttachments,
}: {
  active?: boolean;
  onFocused?: () => void;
  disabled?: boolean;
  initialValue?: string;
  onSend?: (message: string, draft: ComposerDraft) => Promise<void | false>;
  onAddToDraft?: () => void;
  deferDraftClear?: boolean;
  allowAttachmentOnlySend?: boolean;
  hasPendingAttachments?: boolean;
}) => {
  const [value, setValue] = useState(initialValue);
  return (
    <SendBox
      value={value}
      onChange={setValue}
      onSend={onSend}
      active={active}
      onFocused={onFocused}
      disabled={disabled}
      onAddToDraft={onAddToDraft}
      deferDraftClear={deferDraftClear}
      allowAttachmentOnlySend={allowAttachmentOnlySend}
      hasPendingAttachments={hasPendingAttachments}
    />
  );
};

describe('SendBox active-controlled focus', () => {
  it('keeps Enter mapped to Send while Draft box has its own icon action', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onAddToDraft = vi.fn();

    render(<SendBoxHarness initialValue='queued draft' onSend={onSend} onAddToDraft={onAddToDraft} />);
    fireEvent.click(screen.getByTestId('sendbox-add-to-draft-btn'));

    expect(onAddToDraft).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();

    const textarea = screen.getByTestId('sendbox-input');
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    expect(onSend).toHaveBeenCalledWith('queued draft', {
      slashCommand: false,
      hasQuote: false,
      typed: 'queued draft',
    });
  });

  it('gives the action slot to Stop despite a draft when the parent asks for it', () => {
    const onStop = vi.fn().mockResolvedValue(undefined);
    const box = (compactActions: boolean) => (
      <SendBox
        value='kept draft'
        onChange={vi.fn()}
        onSend={vi.fn()}
        onStop={onStop}
        loading
        allowSendWhileLoading
        compactActions={compactActions}
      />
    );
    const view = render(box(false));
    expect(screen.getByTestId('sendbox-send-btn')).toBeInTheDocument();
    view.rerender(box(true));
    expect(screen.queryByTestId('sendbox-send-btn')).toBeNull();
    fireEvent.click(view.container.querySelector('.sendbox-stop-button')!);
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('restores the input when the parent blocks sending', async () => {
    const onSend = vi.fn().mockResolvedValue(false);

    render(<SendBoxHarness initialValue='blocked message' onSend={onSend} />);

    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    expect(onSend).toHaveBeenCalledWith('blocked message', {
      slashCommand: false,
      hasQuote: false,
      typed: 'blocked message',
    });
    await waitFor(() => expect(textarea.value).toBe('blocked message'));
  });

  it('passes the original slash command through the relay-aware composer with a reply quote', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SendBoxHarness initialValue='/compact' onSend={onSend} deferDraftClear />);
    act(() => {
      emitter.emit('sendbox.reply', { messageId: 'previous', content: 'Earlier answer', position: 'left' });
    });
    expect(screen.getByText('Earlier answer')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('sendbox-send-btn'));
    });
    expect(onSend).toHaveBeenCalledWith('> Earlier answer\n\n/compact', {
      slashCommand: true,
      hasQuote: true,
      typed: '/compact',
      decorationSignal: expect.any(AbortSignal),
    });
  });

  it.each([true, false])(
    'includes the quote and DOM attachment in a slash-prefixed body (deferred %s)',
    async (deferDraftClear) => {
      const onSend = vi.fn().mockResolvedValue(undefined);
      previewState.snippets.push({ id: 'snippet', tag: 'p', html: '<p>Selected</p>' });
      try {
        render(<SendBoxHarness initialValue='/tmp/report' onSend={onSend} deferDraftClear={deferDraftClear} />);
        act(() => emitter.emit('sendbox.reply', { messageId: 'previous', content: 'First\nSecond', position: 'left' }));
        await act(async () => {
          fireEvent.click(screen.getByTestId('sendbox-send-btn'));
        });
        expect(onSend).toHaveBeenCalledWith(
          '> First\n> Second\n\n/tmp/report\n\n---\nDOM Snippet (p):\n```html\n<p>Selected</p>\n```',
          {
            slashCommand: true,
            hasQuote: true,
            typed: '/tmp/report',
            ...(deferDraftClear && { decorationSignal: expect.any(AbortSignal) }),
          }
        );
      } finally {
        previewState.snippets = [];
      }
    }
  );

  it.each(['quote', 'DOM fragment'] as const)(
    'aborts the submitted decoration signal when a %s is removed',
    async (kind) => {
      previewState.snippets =
        kind === 'DOM fragment' ? [{ id: 'dom-1', tag: 'article', html: '<article>snapshot</article>' }] : [];
      const onSend = vi.fn<(message: string, draft: ComposerDraft) => Promise<false>>().mockResolvedValue(false);
      const draft = () => <SendBoxHarness initialValue='draft' deferDraftClear onSend={onSend} />;
      const view = render(draft());
      if (kind === 'quote') {
        act(() => emitter.emit('sendbox.reply', { messageId: 'm1', position: 'left', content: 'quoted snapshot' }));
      }
      await act(async () => fireEvent.click(screen.getByTestId('sendbox-send-btn')));
      const [message, submitted] = onSend.mock.lastCall!;
      expect(message).toContain(kind === 'quote' ? 'quoted snapshot' : '<article>snapshot</article>');
      expect(submitted.decorationSignal?.aborted).toBe(false);

      if (kind === 'quote') act(() => emitter.emit('sendbox.reply.clear'));
      else {
        previewState.snippets = [];
        view.rerender(draft());
      }
      expect(submitted.decorationSignal?.aborted).toBe(true);
    }
  );

  it('allows attachment-only sends for an opted-in composer', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<SendBoxHarness onSend={onSend} deferDraftClear allowAttachmentOnlySend hasPendingAttachments />);
    fireEvent.click(screen.getByTestId('sendbox-send-btn'));
    expect(onSend).toHaveBeenCalledWith('', {
      slashCommand: false,
      hasQuote: false,
      typed: '',
      decorationSignal: expect.any(AbortSignal),
    });
  });

  it.each([
    { result: false, edited: true },
    { result: undefined, edited: true },
    { result: undefined, edited: false },
  ])('keeps concurrent draft edits while waiting for delivery ($result, $edited)', async ({ result, edited }) => {
    let finish!: (outcome: void | false) => void;
    const onSend = vi.fn(
      () =>
        new Promise<void | false>((resolve) => {
          finish = resolve;
        })
    );
    render(<SendBoxHarness onSend={onSend} initialValue='submitted' deferDraftClear />);
    const textarea = screen.getByTestId('sendbox-input');
    fireEvent.click(screen.getByTestId('sendbox-send-btn'));
    expect(textarea).toHaveValue('submitted');
    if (edited) fireEvent.change(textarea, { target: { value: 'submitted and typed during validation' } });
    await act(async () => {
      finish(result);
    });
    expect(textarea).toHaveValue(edited ? 'submitted and typed during validation' : '');
  });

  it('uses the platform primary Enter shortcut for Draft box without sending', () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const onAddToDraft = vi.fn();

    render(<SendBoxHarness initialValue='save this for later' onSend={onSend} onAddToDraft={onAddToDraft} />);

    const textarea = screen.getByTestId('sendbox-input');
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter', ctrlKey: true });

    expect(onAddToDraft).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('focuses the textarea on mount when active is true (desktop)', async () => {
    layoutState.isMobile = false;
    render(<SendBoxHarness active={true} />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    await waitFor(() => expect(textarea).toHaveFocus());
  });

  it('focuses on mount when active is omitted (default true, preserves single-conversation behavior)', async () => {
    layoutState.isMobile = false;
    render(<SendBoxHarness />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    await waitFor(() => expect(textarea).toHaveFocus());
  });

  it('does NOT focus on mount when active is false', async () => {
    layoutState.isMobile = false;
    render(
      <div>
        <button type='button'>outside</button>
        <SendBoxHarness active={false} />
      </div>
    );
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    screen.getByRole('button', { name: 'outside' }).focus();
    await waitFor(() => expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus());
    expect(textarea).not.toHaveFocus();
  });

  it('does not force focus on mobile even when active', async () => {
    layoutState.isMobile = true;
    render(
      <div>
        <button type='button'>outside</button>
        <SendBoxHarness active={true} />
      </div>
    );
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    screen.getByRole('button', { name: 'outside' }).focus();
    expect(textarea).not.toHaveFocus();
  });

  it('calls onFocused when the textarea gains focus', () => {
    layoutState.isMobile = false;
    const onFocused = vi.fn();
    render(<SendBoxHarness active={false} onFocused={onFocused} />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    act(() => {
      textarea.focus();
    });
    expect(onFocused).toHaveBeenCalledTimes(1);
  });
});

describe('SendBox selection→focus downward effect', () => {
  it('focuses when active transitions false→true', async () => {
    layoutState.isMobile = false;
    const { rerender } = render(<SendBoxHarness active={false} />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    expect(textarea).not.toHaveFocus();
    rerender(<SendBoxHarness active={true} />);
    await waitFor(() => expect(textarea).toHaveFocus());
  });

  it('focuses once textarea becomes enabled while active (warmup recovery)', async () => {
    layoutState.isMobile = false;
    const { rerender } = render(<SendBoxHarness active={true} disabled={true} />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    expect(textarea).not.toHaveFocus();
    rerender(<SendBoxHarness active={true} disabled={false} />);
    await waitFor(() => expect(textarea).toHaveFocus());
  });

  it('does not move the caret if the box is already focused when it becomes active', async () => {
    layoutState.isMobile = false;
    const { rerender } = render(<SendBoxHarness active={false} initialValue='hello world' />);
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(2, 2);
    });
    rerender(<SendBoxHarness active={true} initialValue='hello world' />);
    await waitFor(() => expect(textarea).toHaveFocus());
    expect(textarea.selectionStart).toBe(2);
  });

  it('never focuses while active stays false', async () => {
    layoutState.isMobile = false;
    render(
      <div>
        <button type='button'>outside</button>
        <SendBoxHarness active={false} />
      </div>
    );
    const textarea = screen.getByTestId('sendbox-input') as HTMLTextAreaElement;
    screen.getByRole('button', { name: 'outside' }).focus();
    await waitFor(() => expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus());
    expect(textarea).not.toHaveFocus();
  });
});
