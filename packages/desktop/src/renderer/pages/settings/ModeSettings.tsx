/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { useLocation } from 'react-router-dom';
import ModelModalContent from '@/renderer/components/settings/SettingsModal/contents/ModelModalContent';
import SettingsPageWrapper from './components/SettingsPageWrapper';

const ModeSettings: React.FC = () => {
  const state = useLocation().state as { aionCli?: boolean } | null;
  return (
    <SettingsPageWrapper contentClassName='max-w-1100px'>
      <ModelModalContent startAtAionCli={state?.aionCli} />
    </SettingsPageWrapper>
  );
};

export default ModeSettings;
