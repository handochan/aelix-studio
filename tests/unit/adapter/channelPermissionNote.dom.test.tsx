import { render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { GoogleModelSelection } from '@/renderer/pages/conversation/platforms/gemini/useGoogleModelSelection';
import DingTalkConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/DingTalkConfigForm';
import DiscordConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/DiscordConfigForm';
import LarkConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/LarkConfigForm';
import SlackConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/SlackConfigForm';
import TelegramConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/TelegramConfigForm';
import WecomConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/WecomConfigForm';
import WeixinConfigForm from '@/renderer/components/settings/SettingsModal/contents/channels/WeixinConfigForm';

const bridge = await vi.hoisted(async () => (await import('../_helpers/recordedBridge')).createRecordedBridge());

vi.mock('@/common/adapter/ipcBridge', () => ({ assistants: bridge.at('assistants'), channel: bridge.at('channel') }));
vi.mock('@/common/adapter/httpBridge', () => ({ httpRequest: async () => ({}) }));
vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({ fetchProviders: async () => [] as unknown[] }));
vi.mock('@/renderer/pages/conversation/platforms/gemini/GoogleModelSelector', () => ({ default: () => null as null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { mode?: string }) => (options?.mode ? `${key} (${options.mode})` : key),
    i18n: { language: 'en-US' },
  }),
}));

const NOTE = 'settings.assistant.channelPermission (agentMode.yolo)';
const forms = [
  ['DingTalk', DingTalkConfigForm],
  ['Discord', DiscordConfigForm],
  ['Lark', LarkConfigForm],
  ['Slack', SlackConfigForm],
  ['Telegram', TelegramConfigForm],
  ['WeCom', WecomConfigForm],
  ['WeChat', WeixinConfigForm],
] as const;

/** Opens the settings of a channel that has one assistant to choose, on the given agent. */
const open = async (Form: (typeof forms)[number][1], agent_id: string) => {
  bridge.replies.set('assistants.list', () => [{ id: 'one', name: 'The only one', name_i18n: {}, agent_id }]);
  render(<Form pluginStatus={null} modelSelection={{} as GoogleModelSelection} onStatusChange={() => {}} />);
  expect((await screen.findAllByText('The only one')).length).toBeGreaterThan(0);
};

beforeEach(() => {
  bridge.reset();
  for (const path of ['channel.getPendingPairings', 'channel.getAuthorizedUsers']) bridge.replies.set(path, () => []);
  bridge.replies.set('channel.getPlatformSettings', () => ({}));
});

it.each(forms)('says beside an assistant on Aelix that conversations of %s ask first', async (_name, Form) => {
  await open(Form, 'builtin-aelix');
  expect(screen.getAllByText(NOTE)).toHaveLength(1);
});

it.each(forms)('promises nothing in %s for an agent with its own rules', async (_name, Form) => {
  await open(Form, 'another-agent');
  expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
});
