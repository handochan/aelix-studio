import type { TMessage } from '@/common/chat/chatLib';
import { splitRunningImages } from '@/renderer/services/runtime/RunningInput/History/marker';

export function getConversationInputHistory(messages: TMessage[], conversation_id?: string): string[] {
  if (!conversation_id) {
    return [];
  }

  const history: string[] = [];
  const seen = new Set<string>();

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.conversation_id !== conversation_id || message.type !== 'text' || message.position !== 'right') {
      continue;
    }

    // Images sent during a run cannot be recalled into the composer. The words that came with them can.
    const content = splitRunningImages(message.content.content).text;
    if (!content.trim() || seen.has(content)) {
      continue;
    }

    seen.add(content);
    history.push(content);
  }

  return history;
}

export function isCaretOnFirstLine(textarea: HTMLTextAreaElement): boolean {
  const selectionStart = textarea.selectionStart ?? 0;
  return !textarea.value.slice(0, selectionStart).includes('\n');
}

export function isCaretOnLastLine(textarea: HTMLTextAreaElement): boolean {
  const selectionEnd = textarea.selectionEnd ?? textarea.value.length;
  return !textarea.value.slice(selectionEnd).includes('\n');
}
