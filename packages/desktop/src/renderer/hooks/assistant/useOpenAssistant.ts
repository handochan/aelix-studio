/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';

/** Open one assistant's settings on the assistants page. */
export function useOpenAssistant(): (assistantId: string) => void {
  const navigate = useNavigate();
  return useCallback(
    (openAssistantId) => {
      void navigate('/assistants', { state: { openAssistantEditor: true, openAssistantId } });
    },
    [navigate]
  );
}
