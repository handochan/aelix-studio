/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Assistant } from '@/common/types/agent/assistantTypes';
import { useAssistantProfileProblem } from '@/renderer/hooks/assistant/useAelixProfiles';
import { Tag, Tooltip } from '@arco-design/web-react';
import { Attention } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';

/**
 * The Aelix profile an assistant follows, with a warning once new chats with it are refused. The reason
 * shows on hover and on keyboard focus (the tooltip makes the badge a tab stop only then), and is text
 * for screen readers.
 */
const ProfileBadge: React.FC<{ assistant: Assistant }> = ({ assistant }) => {
  const { t } = useTranslation();
  const problem = useAssistantProfileProblem(assistant);
  if (!assistant.aelix_profile) return null;
  return (
    <Tooltip content={problem} disabled={!problem} trigger={['hover', 'focus']}>
      <Tag
        size='small'
        color={problem ? 'orange' : undefined}
        icon={problem ? <Attention size={12} fill='currentColor' /> : undefined}
        className='!shrink-0'
        data-testid={`assistant-profile-${assistant.id}`}
      >
        {t('settings.aelixNative.assistantProfile.badge', { profile: assistant.aelix_profile.name })}
        {problem ? <span className='sr-only'>. {problem}</span> : null}
      </Tag>
    </Tooltip>
  );
};

export default ProfileBadge;
