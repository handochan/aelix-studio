/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { BUILTIN_AELIX_AGENT_ID, type AelixProfileRef, type Assistant } from '@/common/types/agent/assistantTypes';
import { useOpenAssistant } from '@/renderer/hooks/assistant/useOpenAssistant';
import { Button, Message } from '@arco-design/web-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mutate } from 'swr';

const P = 'settings.aelixNative.assistantProfile';

/**
 * Turn one listed profile into an assistant, or open the assistant that already follows it. The
 * assistant stores only the reference; its editor opens so the user can rename or adjust it.
 */
const ProfileAssistantButton: React.FC<{ profile: AelixProfileRef; assistants: readonly Assistant[] }> = ({
  profile,
  assistants,
}) => {
  const { t } = useTranslation();
  const openAssistant = useOpenAssistant();
  const [creating, setCreating] = useState(false);
  const existing = assistants.find(
    ({ aelix_profile }) => aelix_profile?.name === profile.name && aelix_profile.scope === profile.scope
  );

  const create = async () => {
    setCreating(true);
    try {
      const assistant = await ipcBridge.assistants.create.invoke({
        name: t(`${P}.assistantName`, { profile: profile.name }),
        agent_id: BUILTIN_AELIX_AGENT_ID,
        aelix_profile: profile,
      });
      void mutate('assistants.list');
      openAssistant(assistant.id);
    } catch {
      console.error('[AelixProfiles] Failed to create an assistant from a profile');
      Message.error(t(`${P}.createFailed`));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Button
      size='mini'
      type='text'
      loading={creating}
      data-testid={`aelix-profile-assistant-${profile.name}`}
      aria-label={t(existing ? `${P}.openNamed` : `${P}.createNamed`, { profile: profile.name })}
      onClick={() => (existing ? openAssistant(existing.id) : void create())}
    >
      {t(existing ? `${P}.open` : `${P}.create`)}
    </Button>
  );
};

export default ProfileAssistantButton;
