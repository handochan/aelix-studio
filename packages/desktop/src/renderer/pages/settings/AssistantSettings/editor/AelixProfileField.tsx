/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AelixProfileRef } from '@/common/types/agent/assistantTypes';
import {
  aelixProfileState,
  findAelixProfile,
  useAelixProfiles,
  type AelixProfileState,
} from '@/renderer/hooks/assistant/useAelixProfiles';
import { AelixProfilePreview } from '@/renderer/pages/settings/ToolsSettings/AelixNative';
import { Alert, Button, Select, Tag } from '@arco-design/web-react';
import { User } from '@icon-park/react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfigRow } from './editorSectionPrimitives';

type AelixProfileFieldProps = {
  value: AelixProfileRef | null;
  onChange: (profile: AelixProfileRef | null) => void;
  getPopupContainer: (node: HTMLElement) => Element;
};

const P = 'settings.aelixNative.assistantProfile';
/** Native's own word for "no profile", which no profile can be named. */
const NO_PROFILE = '--none';

const NOTICES: Partial<Record<AelixProfileState, 'info' | 'warning'>> = {
  unknown: 'info',
  changed: 'warning',
  missing: 'warning',
};

/**
 * The profile an assistant follows, where that profile stands now, and how to catch up with it. The
 * settings shown are read from the profile file; the assistant keeps only the reference.
 */
const AelixProfileField: React.FC<AelixProfileFieldProps> = ({ value, onChange, getPopupContainer }) => {
  const { t } = useTranslation();
  const profiles = useAelixProfiles();
  const [settingsShown, setSettingsShown] = useState(false);
  const [acceptedRevision, setAcceptedRevision] = useState<string>();
  const state = value ? aelixProfileState(value, profiles) : undefined;
  const found = value ? findAelixProfile(profiles, value.name) : undefined;
  const notice = state && NOTICES[state];

  return (
    <div className='mt-16px' data-testid='assistant-aelix-profile'>
      <ConfigRow icon={<User theme='outline' size='14' />} label={t(`${P}.label`)} hint={t(`${P}.hint`)}>
        <Select
          className='w-full'
          getPopupContainer={getPopupContainer}
          value={value?.name ?? NO_PROFILE}
          onChange={(name: string) => {
            const next = name === NO_PROFILE ? null : findAelixProfile(profiles, name)?.ref;
            if (next !== undefined) onChange(next);
          }}
          loading={profiles === undefined}
          data-testid='select-assistant-aelix-profile'
        >
          <Select.Option value={NO_PROFILE}>{t(`${P}.none`)}</Select.Option>
          {profiles?.map(({ ref }) => (
            <Select.Option key={ref.name} value={ref.name}>
              <span className='flex items-center gap-8px'>
                <span className='truncate'>{ref.name}</span>
                <Tag size='small'>{t(`settings.aelixNative.profiles.scope.${ref.scope}`)}</Tag>
              </span>
            </Select.Option>
          ))}
          {value && !found ? (
            <Select.Option value={value.name} disabled>
              {value.name}
            </Select.Option>
          ) : null}
        </Select>
        {value && notice ? (
          <Alert
            type={notice}
            data-testid={`assistant-aelix-profile-${state}`}
            content={t(`${P}.${state}`, { profile: value.name })}
          />
        ) : null}
        {state === 'current' && acceptedRevision === value?.revision ? (
          <Alert type='info' data-testid='assistant-aelix-profile-save' content={t(`${P}.saveToUse`)} />
        ) : null}
        {state === 'current' ? (
          <Button
            type='text'
            size='mini'
            className='!h-auto !px-0 !text-primary-6'
            aria-expanded={settingsShown}
            data-testid='assistant-aelix-profile-settings-toggle'
            onClick={() => setSettingsShown((shown) => !shown)}
          >
            {t(settingsShown ? `${P}.hideSettings` : `${P}.showSettings`)}
          </Button>
        ) : null}
        {found ? (
          <AelixProfilePreview profile={found.ref} expanded={state === 'changed' || settingsShown}>
            {/* The new version is accepted only below its own settings. */}
            {state === 'changed' ? (
              <Button
                size='small'
                type='primary'
                data-testid='assistant-aelix-profile-use-new'
                onClick={() => {
                  setAcceptedRevision(found.ref.revision);
                  onChange(found.ref);
                }}
              >
                {t(`${P}.useNew`)}
              </Button>
            ) : null}
          </AelixProfilePreview>
        ) : null}
      </ConfigRow>
    </div>
  );
};

export default AelixProfileField;
