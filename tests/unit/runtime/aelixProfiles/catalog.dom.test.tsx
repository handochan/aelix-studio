/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * An assistant follows a profile by reference. These tests cover how Studio tells whether that
 * reference still matches the profile file.
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { profile: string }) => `${key}(${values?.profile})` }),
}));

const userChange = vi.hoisted(() => [] as (() => void)[]);

vi.mock('@/renderer/hooks/context/AuthContext', () => ({
  onUserChange: (handler: () => void) => {
    userChange.push(handler);
    return () => undefined;
  },
}));

import { supportsAelixProfiles } from '@/common/types/agent/assistantTypes';
import { aelixProfileState, useAssistantProfileProblem } from '@/renderer/hooks/assistant/useAelixProfiles';
import { aelixAssistant, installProfileHelper, listReply, REVIEWER, REVIEWER_EDITED, WRITER } from './helper';

const entries = (...refs: (typeof REVIEWER)[]) => refs.map((ref) => ({ ref, description: '' }));
const CHANGED = 'settings.aelixNative.assistantProfile.changed(reviewer)';
const MISSING = 'settings.aelixNative.assistantProfile.missing(reviewer)';

/** A fresh cache per test. Focus is not throttled, so a test can return to the window at once. */
const wrapper = ({ children }: React.PropsWithChildren) => (
  <SWRConfig value={{ provider: () => new Map(), focusThrottleInterval: 0, dedupingInterval: 0 }}>{children}</SWRConfig>
);
const renderProblem = (assistant = aelixAssistant()) =>
  renderHook(() => useAssistantProfileProblem(assistant), { wrapper });

describe('the state of an assistant profile', () => {
  it.each([
    ['current', entries(WRITER, REVIEWER)],
    ['changed', entries(REVIEWER_EDITED)],
    ['changed', entries({ ...REVIEWER, scope: 'bundled' as const })],
    ['missing', entries(WRITER)],
    ['missing', []],
    ['unknown', null],
    ['checking', undefined],
  ] as const)('is %s for the profiles %j', (state, profiles) => {
    expect(aelixProfileState(REVIEWER, profiles)).toBe(state);
  });

  it('takes a host that never returns the field as one that cannot start with a profile', () => {
    const { aelix_profile: _aelix_profile, ...older } = aelixAssistant();
    expect(supportsAelixProfiles([older])).toBe(false);
    expect(supportsAelixProfiles([aelixAssistant({ aelix_profile: null })])).toBe(true);
  });
});

describe('what holds an assistant back', () => {
  let helper: ReturnType<typeof installProfileHelper>;

  beforeEach(() => {
    helper = installProfileHelper([REVIEWER]);
  });

  afterEach(() => {
    cleanup();
    delete window.__studioNativeResources;
  });

  it('is nothing while the profile file is the version the assistant refers to', async () => {
    const { result } = renderProblem();
    await waitFor(() => expect(helper.listed()).toBe(1));
    await act(async () => {});
    expect(result.current).toBeUndefined();
  });

  it.each([
    ['the file changed', [REVIEWER_EDITED], CHANGED],
    ['the file was renamed or deleted', [WRITER], MISSING],
  ])('is said when %s', async (_case, profiles, problem) => {
    helper.state.profiles = profiles;
    const { result } = renderProblem();
    await waitFor(() => expect(result.current).toBe(problem));
  });

  it('is found out on return to the window, because profiles are edited outside Studio', async () => {
    const { result } = renderProblem();
    await waitFor(() => expect(helper.listed()).toBe(1));
    await act(async () => {});
    expect(result.current).toBeUndefined();

    helper.state.profiles = [REVIEWER_EDITED];
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current).toBe(CHANGED));
  });

  it('is nothing when the list cannot be read: the runtime still checks the profile', async () => {
    helper.state.failing = true;
    const { result } = renderProblem();
    await waitFor(() => expect(helper.listed()).toBe(1));
    await act(async () => {});
    expect(result.current).toBeUndefined();
  });

  it('is not judged from the first page of a longer list', async () => {
    helper.request.mockImplementation(async (command) =>
      command.cursor ? listReply([WRITER]) : listReply([REVIEWER_EDITED], 'page-2')
    );
    const { result } = renderProblem(aelixAssistant({ aelix_profile: WRITER }));
    await waitFor(() => expect(helper.request).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(result.current).toBeUndefined();
  });

  it('is forgotten when another user signs in, before their list is read', async () => {
    helper.state.profiles = [REVIEWER_EDITED];
    const assistant = aelixAssistant();
    // Without a test cache, so the hook and the sign-in handler share the cache of the app.
    const { result } = renderHook(() => useAssistantProfileProblem(assistant));
    await waitFor(() => expect(result.current).toBe(CHANGED));

    helper.request.mockImplementation(() => new Promise(() => {}));
    act(() => userChange.forEach((handler) => handler()));
    await waitFor(() => expect(result.current).toBeUndefined());
  });

  it('is not judged from a list that never ends, which is read for 25 pages at most', async () => {
    let page = 0;
    helper.request.mockImplementation(async () => {
      page++;
      return listReply([{ ...WRITER, name: `p${String(page).padStart(3, '0')}` }], `after-${page}`);
    });
    const { result } = renderProblem();
    await waitFor(() => expect(helper.request).toHaveBeenCalledTimes(25));
    await act(async () => {});
    expect(helper.request).toHaveBeenCalledTimes(25);
    expect(result.current).toBeUndefined();
  });

  it('does not run the helper for an assistant without a profile', async () => {
    renderProblem(aelixAssistant({ aelix_profile: null }));
    await act(async () => {});
    expect(helper.request).not.toHaveBeenCalled();
  });
});
