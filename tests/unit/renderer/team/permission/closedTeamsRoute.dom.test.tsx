/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { Outlet } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ status: 'authenticated', user: null }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/renderer/hooks/system/useCrossSessionRateLimitNotice', () => ({ useCrossSessionRateLimitNotice: () => {} }));
vi.mock('@renderer/components/layout/DocumentTitle', () => ({ default: () => null }));
vi.mock('@renderer/pages/team/permission/ClosedTeams', () => ({ default: () => <i data-testid='closed-teams' /> }));
vi.mock('@renderer/pages/guid', () => ({ default: () => <p>start page</p> }));
vi.mock('@renderer/pages/settings/SystemSettings', () => ({ default: () => <p>settings</p> }));
vi.mock('@renderer/pages/login', () => ({ default: () => <p>sign in</p> }));

import PanelRoute from '@renderer/components/layout/Router';

describe('what is still to come for Teams without a page', () => {
  afterEach(cleanup);

  it.each([
    ['#/guid', 'start page'],
    ['#/settings/about', 'settings'],
  ])('is looked after on every page of a signed-in user: %s', async (hash, text) => {
    window.location.hash = hash;
    auth.status = 'authenticated';
    render(<PanelRoute layout={<Outlet />} />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByTestId('closed-teams')).toBeInTheDocument();
  });

  it('is not looked after without one', async () => {
    window.location.hash = '#/guid';
    auth.status = 'unauthenticated';
    render(<PanelRoute layout={<Outlet />} />);
    expect(await screen.findByText('sign in')).toBeInTheDocument();
    expect(screen.queryByTestId('closed-teams')).not.toBeInTheDocument();
  });
});
