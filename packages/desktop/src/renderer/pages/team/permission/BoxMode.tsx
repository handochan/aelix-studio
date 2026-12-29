/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect } from 'react';
import { useAcpConfigOptions, type AcpConfigOptionsPort } from '@/renderer/hooks/agent/useAcpConfigOptions';

type Props = {
  conversation_id: string;
  configOptionsPort: AcpConfigOptionsPort;
  onBoxMode: (conversation_id: string, mode: string | undefined) => void;
};

/**
 * Reports what the permission box of one agent of the Team shows, also while the box is not on the page. For an agent
 * that is still starting this is what was last seen.
 */
const BoxMode: React.FC<Props> = ({ conversation_id, configOptionsPort, onBoxMode }) => {
  const { mode } = useAcpConfigOptions({ conversation_id, configOptionsPort });
  const current = mode?.currentValue ?? undefined;
  useEffect(() => onBoxMode(conversation_id, current), [conversation_id, current, onBoxMode]);
  useEffect(() => () => onBoxMode(conversation_id, undefined), [conversation_id, onBoxMode]);
  return null;
};

export default BoxMode;
