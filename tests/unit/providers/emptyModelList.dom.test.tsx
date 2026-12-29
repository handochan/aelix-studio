/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * The list of models for a channel, as long as Aion CLI has none.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigate = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/utils/navigation', () => ({ globalNavigate: navigate }));
vi.mock('@/renderer/pages/conversation/Preview', () => ({ usePreviewContext: () => ({ isOpen: false }) }));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => null }));

import GoogleModelSelector from '@/renderer/pages/conversation/platforms/gemini/GoogleModelSelector';
import type { GoogleModelSelection } from '@/renderer/pages/conversation/platforms/gemini/useGoogleModelSelection';

const open = (models: string[]) => {
  const provider = { id: 'p', name: 'Local', platform: 'custom', base_url: '', api_key: '', models };
  const selection = {
    providers: [provider],
    getAvailableModels: () => models,
    formatModelLabel: (_provider: unknown, name?: string) => name ?? '',
    handleSelectModel: vi.fn(),
  } as unknown as GoogleModelSelection;
  render(<GoogleModelSelector selection={selection} variant='settings' />);
  fireEvent.click(screen.getByRole('button'));
};

describe('model list of a channel', () => {
  beforeEach(() => navigate.mockClear());

  it('says why it is empty, and leads to the place where a model is added', async () => {
    open([]);
    expect(await screen.findByText('settings.noConfiguredModels')).toBeInTheDocument();
    fireEvent.click(screen.getByText('settings.addAionModel'));
    expect(navigate).toHaveBeenCalledWith('/settings/model', { state: { aionCli: true } });
  });

  it('shows only the models where there are some', async () => {
    open(['one']);
    expect(await screen.findByText('one')).toBeInTheDocument();
    expect(screen.queryByText('settings.noConfiguredModels')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.addAionModel')).not.toBeInTheDocument();
  });
});
