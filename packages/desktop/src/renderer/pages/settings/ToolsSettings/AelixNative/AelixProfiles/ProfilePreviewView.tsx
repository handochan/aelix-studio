/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert, Spin } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { leavesOutTeamTools } from '@/renderer/hooks/assistant/useAelixProfiles';
import { differenceField, differenceValue } from '@/renderer/pages/conversation/runtime/AelixSessionControls/labels';
import type { ProfilePreview, ResourceFailure } from '@/renderer/services/runtime/NativeResources';
import { approvalModeLabel, failureLabel, promptModeLabel, type Label } from '../labels';

export type PreviewState =
  | { name: string; status: 'loading' }
  | { name: string; status: 'ready'; profile: ProfilePreview }
  | { name: string; status: 'changed' }
  | { name: string; status: 'failed'; failure: ResourceFailure };

const P = 'settings.aelixNative.profiles';

const listValue = (values: readonly string[] | null, inherit: string, none: string) =>
  values === null ? inherit : values.length === 0 ? none : values.join(', ');

/**
 * The settings one profile version brings, read-only. They include everything that can widen what the
 * agent may do, because the user accepts a new version from them. The role, output limit and timeout
 * are left out: they apply only when another agent delegates to the profile.
 */
const ProfilePreviewView: React.FC<{ state: PreviewState }> = ({ state }) => {
  const { t } = useTranslation();
  if (state.status === 'loading') return <Spin size={16} />;
  if (state.status === 'changed') return <Alert type='warning' content={t(`${P}.changed`)} />;
  if (state.status === 'failed') {
    const label: Label =
      state.failure.reason === 'PROFILE_UNAVAILABLE' ? { key: `${P}.unavailable` } : failureLabel(state.failure);
    return <Alert type='warning' content={t(label.key, label.values)} />;
  }
  const { profile } = state;
  const { policy } = profile;
  const inherit = t(`${P}.inherit`);
  const none = t(`${P}.none`);
  // In the words of the card that compares two versions in a chat.
  const policyRow = (field: keyof ProfilePreview['policy']): [string, string] => [
    differenceField(t, field),
    differenceValue(t, field, policy[field]),
  ];
  const fields: [string, string][] = [
    [t(`${P}.source`), profile.source],
    [t(`${P}.model`), [profile.provider, profile.model].filter(Boolean).join(' / ') || inherit],
    [differenceField(t, 'thinking'), policy.thinking ?? inherit],
    [t(`${P}.tools`), listValue(profile.tools, inherit, none)],
    policyRow('builtinTools'),
    ...(policy.excludeTools.length > 0 ? [policyRow('excludeTools')] : []),
    [t(`${P}.skills`), listValue(profile.skills, inherit, none)],
    policyRow('inheritSkills'),
    policyRow('extensions'),
    policyRow('inheritExtensions'),
    policyRow('contextFiles'),
    [t(`${P}.delegatesTo`), listValue(policy.agents, t(`${P}.allProfiles`), none)],
    [
      t(`${P}.approvalMode`),
      t(approvalModeLabel(profile.approvalMode).key, approvalModeLabel(profile.approvalMode).values),
    ],
    [t(`${P}.promptMode`), t(promptModeLabel(profile.promptMode).key, promptModeLabel(profile.promptMode).values)],
  ];
  return (
    <div className='flex flex-col gap-6px text-12px' data-testid={`aelix-profile-preview-${profile.ref.name}`}>
      {fields.map(([name, value]) => (
        <div key={name} className='flex gap-8px'>
          <span className='w-120px shrink-0 text-t-secondary'>{name}</span>
          <span className='min-w-0 break-all text-t-primary'>{value}</span>
        </div>
      ))}
      {leavesOutTeamTools(profile.tools) ? (
        <span className='text-t-secondary'>{t(`${P}.withoutTeamTools`, { profile: profile.ref.name })}</span>
      ) : null}
      <div className='flex flex-col gap-4px'>
        <span className='text-t-secondary'>
          {t(`${P}.prompt`)}
          {profile.promptTruncated ? ` ${t(`${P}.truncated`)}` : ''}
        </span>
        <pre
          // Focusable, so that the whole prompt can be scrolled with the keyboard.
          tabIndex={0}
          aria-label={t(`${P}.prompt`)}
          className='m-0 max-h-240px overflow-auto whitespace-pre-wrap rd-6px bg-fill-1 p-8px text-t-primary'
        >
          {profile.promptPreview}
        </pre>
      </div>
    </div>
  );
};

export default ProfilePreviewView;
