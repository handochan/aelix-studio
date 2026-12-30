/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  quitAndInstallMock: vi.fn(),
  getOfflineMode: vi.fn(),
  setOfflineMode: vi.fn(),
  autoUpdateCheckMock: vi.fn(),
  updateCheckMock: vi.fn(),
  messageInfoMock: vi.fn(),
  messageErrorMock: vi.fn(),
  language: 'en-US',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: mocks.language },
    t: (key: string, params?: Record<string, string>) =>
      key === 'update.preparingInstall'
        ? '准备安装...'
        : key === 'settings.updateReadyInstall'
          ? `${params?.version} 已就绪, 立即安装`
          : key,
  }),
}));

vi.mock('@arco-design/web-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arco-design/web-react')>();
  return {
    ...actual,
    Message: { ...actual.Message, info: mocks.messageInfoMock, error: mocks.messageErrorMock },
  };
});

vi.mock('@/common', () => ({
  ipcBridge: {
    systemSettings: {
      getOfflineMode: { invoke: mocks.getOfflineMode },
      setOfflineMode: { invoke: mocks.setOfflineMode },
      offlineModeChanged: { on: vi.fn(() => () => {}) },
      getAutoUpdateEnabled: { invoke: vi.fn().mockResolvedValue(true) },
      setAutoUpdateEnabled: { invoke: vi.fn().mockResolvedValue(undefined) },
    },
    autoUpdate: {
      quitAndInstall: {
        invoke: mocks.quitAndInstallMock,
      },
      check: { invoke: mocks.autoUpdateCheckMock },
    },
    update: {
      check: { invoke: mocks.updateCheckMock },
    },
  },
}));

vi.mock('@/renderer/utils/platform', () => ({
  isElectronDesktop: () => true,
  openExternalUrl: vi.fn(),
}));

vi.mock('@/renderer/components/settings/SettingsModal/settingsViewContext', () => ({
  useSettingsViewMode: () => 'modal',
}));

vi.mock('@/renderer/components/settings/SettingsModal/contents/FeedbackReportModal', () => ({
  default: () => null,
}));

import AboutModalContent from '@/renderer/components/settings/SettingsModal/contents/AboutModalContent';
import { setUpdateReadyState } from '@/renderer/components/settings/updateReadyState';

describe('AboutModalContent update ready state', () => {
  beforeEach(() => {
    vi.stubGlobal('__STUDIO_UPDATES_APPROVED__', true);
    vi.stubGlobal('__APP_VERSION__', '2.1.13');
    mocks.getOfflineMode.mockResolvedValue(false);
    mocks.setOfflineMode.mockResolvedValue(undefined);
    mocks.quitAndInstallMock.mockResolvedValue(undefined);
    mocks.autoUpdateCheckMock.mockResolvedValue({ success: true });
    mocks.updateCheckMock.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.1.13', updateAvailable: false, latest: null },
    });
  });

  afterEach(() => {
    setUpdateReadyState({ ready: false, version: '' });
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('offers a manual installer on the first Beta instead of checking in the app', async () => {
    vi.stubGlobal('__APP_VERSION__', '0.1.0-beta.1');
    const { openExternalUrl } = await import('@/renderer/utils/platform');
    render(<AboutModalContent />);

    expect(screen.getByText('update.inAppUpdatesDisabled')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'update.downloadInstaller' }));
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith('https://github.com/handochan/aelix-studio/releases')
    );
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();
  });

  it('keeps the closed-updater notice in offline mode without an offline update hint', async () => {
    vi.stubGlobal('__APP_VERSION__', '0.1.0-beta.1');
    mocks.getOfflineMode.mockResolvedValue(true);
    render(<AboutModalContent />);

    await waitFor(() => expect(screen.getByTestId('studio-offline-mode')).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByTestId('studio-updates-closed')).toBeVisible();
    expect(screen.getByText('update.inAppUpdatesDisabled')).toBeVisible();
    expect(screen.getByRole('button', { name: 'update.downloadInstaller' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'settings.checkForUpdates' })).not.toBeInTheDocument();
    expect(screen.queryByText('settings.offlineUpdateHint')).not.toBeInTheDocument();
    expect(mocks.updateCheckMock).not.toHaveBeenCalled();
  });

  it.each([
    ['ko-KR', 'install.ko-KR.md'],
    ['ja-JP', 'install.md'],
  ])('opens the user guide for help in %s', async (language, guide) => {
    mocks.language = language;
    const { openExternalUrl } = await import('@/renderer/utils/platform');
    render(<AboutModalContent />);
    fireEvent.click(screen.getByText('settings.helpDocumentation'));
    expect(existsSync(`docs/guides/studio/${guide}`)).toBe(true);
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith(
        `https://github.com/handochan/aelix-studio/blob/main/docs/guides/studio/${guide}`
      )
    );
  });

  it('opens the Studio issue tracker for contact', async () => {
    const { openExternalUrl } = await import('@/renderer/utils/platform');
    render(<AboutModalContent />);
    fireEvent.click(screen.getByText('settings.contactMe'));
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith('https://github.com/handochan/aelix-studio/issues')
    );
  });

  it('persists the automatic-update switch through desktop settings', async () => {
    const { ipcBridge } = await import('@/common');
    render(<AboutModalContent />);
    const toggle = screen.getByRole('switch', { name: 'settings.autoUpdateCheck' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(ipcBridge.systemSettings.setAutoUpdateEnabled.invoke).toHaveBeenCalledWith({ enabled: false })
    );
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('persists offline mode and disables the manual check with a hint', async () => {
    render(<AboutModalContent />);
    const toggle = screen.getByTestId('studio-offline-mode');
    expect(toggle).toHaveAccessibleName('settings.offlineMode');
    const check = screen.getByRole('button', { name: 'settings.checkForUpdates' });
    await waitFor(() => expect(check).toBeEnabled());
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setOfflineMode).toHaveBeenCalledWith({ enabled: true }));
    expect(await screen.findByText('settings.offlineUpdateHint')).toBeVisible();
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(mocks.autoUpdateCheckMock).not.toHaveBeenCalled();
  });

  it('replaces check update with ready-to-install when an update package is ready', async () => {
    render(<AboutModalContent />);

    expect(screen.getByRole('button', { name: 'settings.checkForUpdates' })).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('aionui-update-ready-state-changed', {
          detail: {
            ready: true,
            version: '2.1.14',
          },
        })
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: '2.1.14 已就绪, 立即安装' }));

    expect(mocks.quitAndInstallMock).toHaveBeenCalledTimes(1);
  });

  it('shows preparing loading state for ready auto-update install from About', async () => {
    let rejectInstall!: (error: Error) => void;
    mocks.quitAndInstallMock.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInstall = reject;
        })
    );

    render(<AboutModalContent />);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('aionui-update-ready-state-changed', {
          detail: {
            ready: true,
            version: '2.1.14',
          },
        })
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: '2.1.14 已就绪, 立即安装' }));

    expect(await screen.findByRole('button', { name: '准备安装...' })).toBeDisabled();
    expect(mocks.quitAndInstallMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectInstall(new Error('prepare failed'));
    });

    expect(await screen.findByRole('button', { name: '2.1.14 已就绪, 立即安装' })).not.toBeDisabled();
  });

  it('reveals the notification card only when an update is available, with no toast', async () => {
    mocks.updateCheckMock.mockResolvedValue({
      success: true,
      data: {
        currentVersion: '2.1.13',
        updateAvailable: true,
        latest: {
          tagName: 'v2.1.14',
          version: '2.1.14',
          name: 'v2.1.14',
          body: 'notes',
          htmlUrl: 'https://example.com/r',
          prerelease: false,
          draft: false,
          assets: [],
        },
      },
    });
    const availableListener = vi.fn();
    window.addEventListener('aionui-update-available', availableListener);

    render(<AboutModalContent />);
    const check = screen.getByRole('button', { name: 'settings.checkForUpdates' });
    await waitFor(() => expect(check).toBeEnabled());
    fireEvent.click(check);

    await waitFor(() => {
      expect(availableListener).toHaveBeenCalledTimes(1);
    });
    const detail = (availableListener.mock.calls[0][0] as CustomEvent).detail;
    expect(detail.kind).toBe('available');
    expect(detail.updateInfo.version).toBe('2.1.14');
    expect(mocks.messageInfoMock).not.toHaveBeenCalled();

    window.removeEventListener('aionui-update-available', availableListener);
  });

  it('shows an up-to-date toast and no card when there is no update', async () => {
    const availableListener = vi.fn();
    window.addEventListener('aionui-update-available', availableListener);

    render(<AboutModalContent />);
    const check = screen.getByRole('button', { name: 'settings.checkForUpdates' });
    await waitFor(() => expect(check).toBeEnabled());
    fireEvent.click(check);

    await waitFor(() => {
      expect(mocks.messageInfoMock).toHaveBeenCalledWith('update.alreadyLatest');
    });
    expect(availableListener).not.toHaveBeenCalled();

    window.removeEventListener('aionui-update-available', availableListener);
  });
});
