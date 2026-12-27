import type { IMessageAcpToolCall, TMessage } from '@/common/chat/chatLib';
import type { ChildQuestion, QuestionOption } from '@/renderer/services/runtime/ChildRecords';
import { parseSubagentProgress } from '../parser';

const TASK_CHARS = 80;

/** DOM ID of a question's card, for what leads to it. */
export const questionCardId = (id: string): string => 'question-card:' + id;

/** Aelix's three fixed choices, by option ID and kind; any other option keeps the label it came with. */
const OPTION_KEYS = new Map([
  ['allow-once:allow_once', 'acp.subagents.approval.options.allowOnce' as const],
  // Native scopes this one to the asking child's own session.
  ['allow-always:allow_always', 'acp.subagents.approval.options.allowAgent' as const],
  ['reject-once:reject_once', 'acp.subagents.approval.options.reject' as const],
]);

export function optionKey(option: QuestionOption, fromChild: boolean) {
  if (option.kind === 'allow_always' && !fromChild) return undefined;
  return OPTION_KEYS.get(option.id + ':' + option.kind);
}

/**
 * Text the user decides on, with characters that would hide or reorder it made visible:
 * controls (except line breaks and tabs), line separators, and whatever renders as nothing,
 * such as bidirectional marks, fillers and tags. The two joiners stay as they are: Persian
 * words and many emoji are written with them.
 */
const HIDDEN = /[^\P{Cc}\n\t]|[\u2028\u2029]|(?![\u200c\u200d])\p{Default_Ignorable_Code_Point}/gu;
export const visibleText = (value: string): string =>
  value.replace(HIDDEN, (character) => {
    const code = (character.codePointAt(0) ?? 0).toString(16).padStart(4, '0');
    return code.length > 4 ? `\\u{${code}}` : '\\u' + code;
  });

/** What the tool would do: its command, or its whole input as JSON. */
export function questionDetail(input: Record<string, unknown> | null): { command: boolean; text: string } | null {
  if (!input) return null;
  if (typeof input.command === 'string' && input.command) return { command: true, text: visibleText(input.command) };
  const rest = Object.entries(input).filter(([key]) => key !== 'description');
  if (rest.length === 0) return null;
  return { command: false, text: visibleText(JSON.stringify(Object.fromEntries(rest), null, 2)) };
}

type ToolCall = IMessageAcpToolCall['content']['update'] & { raw_input?: Record<string, unknown> };

/**
 * Who asks, as the chat already names it: the child's place on its parent card, and that
 * card's call with the task it was given. Null parts are not in the loaded messages.
 */
export function questionOrigin(
  list: readonly TMessage[],
  { child, parentCardId }: ChildQuestion
): { index: number | null; parent: string | null } {
  const card = list.find(
    (message): message is IMessageAcpToolCall =>
      message.type === 'acp_tool_call' && message.content?.update?.tool_call_id === parentCardId
  );
  if (!card || !child) return { index: null, parent: null };
  // ACP's own card for a child without a parent call holds that one child.
  if (parentCardId === 'aelix-child:' + child.id) return { index: 1, parent: null };
  const meta = card.content._meta as Record<string, unknown> | undefined;
  const rows = parseSubagentProgress(meta?.['aelix/subagents'])?.children ?? [];
  const at = rows.findIndex((row) => row.id === child.id);
  const { title, rawInput, raw_input } = card.content.update as ToolCall;
  const task = (rawInput ?? raw_input)?.task;
  const words = typeof task === 'string' ? visibleText(task).replace(/\s+/g, ' ').trim() : '';
  const points = [...words];
  const short = points.length > TASK_CHARS ? points.slice(0, TASK_CHARS).join('') + '…' : words;
  return { index: at < 0 ? null : at + 1, parent: [title, short].filter(Boolean).join(': ') || null };
}
