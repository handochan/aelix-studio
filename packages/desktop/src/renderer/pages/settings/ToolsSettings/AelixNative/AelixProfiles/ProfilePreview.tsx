/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { Alert } from '@arco-design/web-react';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AelixProfileRef } from '@/common/types/agent/assistantTypes';
import { useRefreshAelixProfiles } from '@/renderer/hooks/assistant/useAelixProfiles';
import { useNativeClient } from '../useNativeClient';
import ProfilePreviewView, { type PreviewState } from './ProfilePreviewView';

type ProfilePreviewProps = {
  profile: AelixProfileRef;
  /** Show all settings, not only one that keeps chats from starting. */
  expanded: boolean;
  /** Shown once this exact version is read and a chat can start with it, such as the button that accepts it. */
  children?: React.ReactNode;
};

/** The settings of exactly this profile version, read from the profile file each time it is shown. */
const ProfilePreview: React.FC<ProfilePreviewProps> = ({ profile: { name, revision }, expanded, children }) => {
  const { t } = useTranslation();
  const client = useNativeClient({ observeRuntime: false });
  const refreshProfiles = useRefreshAelixProfiles();
  const [state, setState] = useState<PreviewState>({ name, status: 'loading' });

  useEffect(() => {
    if (!client) return;
    let wanted = true;
    setState({ name, status: 'loading' });
    void client.global.showProfile(name).then((reply) => {
      if (!wanted) return;
      if (reply.status !== 'success') {
        setState({ name, status: 'failed', failure: reply });
      } else if (reply.data.ref.revision === revision) {
        setState({ name, status: 'ready', profile: reply.data });
      } else {
        // The file changed after the list was read. The new list brings the version to show.
        setState({ name, status: 'changed' });
        refreshProfiles();
      }
    });
    return () => {
      wanted = false;
    };
  }, [client, name, refreshProfiles, revision]);

  const ready = state.status === 'ready' && state.profile.ref.revision === revision ? state.profile : undefined;
  // Native loads a profile's own extensions only at launch, so it refuses such a profile in a session.
  const startable = ready && ready.policy.extensions.length === 0;
  return (
    <>
      {ready && !startable ? (
        <Alert
          type='warning'
          data-testid={`aelix-profile-extensions-${name}`}
          content={t('settings.aelixNative.assistantProfile.extensions', { profile: name })}
        />
      ) : null}
      {expanded ? <ProfilePreviewView state={state} /> : null}
      {startable ? children : null}
    </>
  );
};

export default ProfilePreview;
