/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

// Representative English copy for the keys under test so the forbidden-phrase
// assertions are meaningful; every other key echoes so it stays assertable.
const COPY: Record<string, string> = {
  'common.backendStartup.pendingSlow.title': 'Starting up',
  'common.backendStartup.pendingSlow.description':
    "AionCore is starting up, please wait. If it doesn't respond after a while, you can quit and reopen the app.",
  'common.backendStartup.exited.title': "Startup didn't complete",
  'common.backendStartup.exited.description':
    'AionCore could not finish starting and has exited. Please restart the app; if this keeps happening, please send diagnostics.',
  'common.backendStartup.exited.sendDiagnostics': 'Send diagnostics',
  'common.backendStartup.incompleteInstallation.description':
    'Your installation is missing required local resources. Please download and reinstall the latest AionUi; if it persists after reinstalling, check whether antivirus quarantined AionCore.',
};

const appLanguage = vi.hoisted(() => ({ current: 'en' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => COPY[key] ?? key,
    i18n: { language: appLanguage.current },
  }),
}));

// Keep the installation-integrity module importable in jsdom without a real
// feedback pipeline.
vi.mock('@/renderer/services/feedback/submitFeedbackReport', () => ({
  submitFeedbackReport: vi.fn().mockResolvedValue(undefined),
}));

// Only the restart goes to Electron. Everything else keeps the real bridge, so that a request to the Host shows up.
const { restart } = vi.hoisted(() => ({ restart: vi.fn() }));
vi.mock('@/common', async (importOriginal) => {
  const { ipcBridge } = await importOriginal<typeof import('@/common')>();
  return {
    ipcBridge: { ...ipcBridge, application: { ...ipcBridge.application, restart: { invoke: restart } } },
  };
});

const FORBIDDEN_PHRASES = ['missing required local resources', 'reinstall', 'antivirus', 'quarantine'];

import BackendStartingView from '@/renderer/components/layout/BackendStartingView';
import {
  InstallationIntegrityFooter,
  getBackendStartupDialogKind,
  getBackendStartupFailureDescription,
  getBackendStartupInstallationDescription,
  getInstallationIntegrityDiagnosticsSentText,
  getInstallationIntegrityModalActions,
  getInstallationIntegrityTitle,
} from '@/renderer/components/layout/InstallationIntegrityDialog';

const echoT = ((key: string) => key) as unknown as Parameters<typeof getInstallationIntegrityTitle>[0];

describe('AC-4: BackendStartingView (pending-slow, process alive)', () => {
  it('shows benign starting copy without any reinstall / antivirus / missing-resource wording', () => {
    render(<BackendStartingView />);

    const description = screen.getByTestId('backend-starting-description').textContent ?? '';
    expect(description.length).toBeGreaterThan(0);
    for (const phrase of FORBIDDEN_PHRASES) {
      expect(description.toLowerCase()).not.toContain(phrase.toLowerCase());
    }
  });

  it('renders no buttons (no report / download / restart / quit controls)', () => {
    render(<BackendStartingView />);

    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByTestId('installation-integrity-report')).toBeNull();
    expect(screen.queryByTestId('installation-integrity-download')).toBeNull();
  });
});

describe('AC-5: backend_exited honest-failure wiring', () => {
  it('uses the exited title and keeps a report action but no download action', () => {
    expect(getInstallationIntegrityTitle(echoT, 'backend_exited')).toBe('common.backendStartup.exited.title');

    const actions = getInstallationIntegrityModalActions(echoT, { diagnosticsKind: 'backend_exited' });
    expect(actions.reportText).toBe('common.backendStartup.exited.sendDiagnostics');
    // No download / reinstall button for a process that was proven to exist.
    expect(actions.downloadText).toBeUndefined();
    expect(actions.recoverText).toBeUndefined();
  });

  it('regression: genuine incomplete-installation still keeps the reinstall copy and download action', () => {
    const description = getBackendStartupInstallationDescription(
      echoT as unknown as Parameters<typeof getBackendStartupInstallationDescription>[0]
    );
    expect(description).toBe('common.backendStartup.incompleteInstallation.description');

    const actions = getInstallationIntegrityModalActions(echoT, { diagnosticsKind: 'incomplete_installation' });
    expect(actions.downloadText).toBe('common.backendStartup.incompleteInstallation.downloadLatest');
  });
});

// Sentry 136646113 — dedicated port-report-timeout kind plus the neutralized
// startup_failed fallback kind. Neither may expose the download/reinstall path.
describe('port_report_timeout and startup_failed dialog wiring (Sentry 136646113)', () => {
  it('uses the port-report-timeout copy with a report action but no download action', () => {
    expect(getInstallationIntegrityTitle(echoT, 'port_report_timeout')).toBe(
      'common.backendStartup.portReportTimeout.title'
    );
    expect(getInstallationIntegrityDiagnosticsSentText(echoT, 'port_report_timeout')).toBe(
      'common.backendStartup.portReportTimeout.diagnosticsSent'
    );

    const actions = getInstallationIntegrityModalActions(echoT, { diagnosticsKind: 'port_report_timeout' });
    expect(actions.reportText).toBe('common.backendStartup.portReportTimeout.sendDiagnostics');
    expect(actions.downloadText).toBeUndefined();
    expect(actions.recoverText).toBeUndefined();
  });

  it('uses the neutral startup-failed copy for the fallback kind, with no download action', () => {
    expect(getInstallationIntegrityTitle(echoT, 'startup_failed')).toBe('common.backendStartup.startupFailed.title');
    expect(getInstallationIntegrityDiagnosticsSentText(echoT, 'startup_failed')).toBe(
      'common.backendStartup.startupFailed.diagnosticsSent'
    );

    const actions = getInstallationIntegrityModalActions(echoT, { diagnosticsKind: 'startup_failed' });
    expect(actions.reportText).toBe('common.backendStartup.startupFailed.sendDiagnostics');
    expect(actions.downloadText).toBeUndefined();
    expect(actions.recoverText).toBeUndefined();
  });

  it('regression: incomplete_installation keeps the reinstall copy and the download action', () => {
    expect(getInstallationIntegrityTitle(echoT, 'incomplete_installation')).toBe(
      'common.backendStartup.incompleteInstallation.title'
    );

    const actions = getInstallationIntegrityModalActions(echoT, { diagnosticsKind: 'incomplete_installation' });
    expect(actions.downloadText).toBe('common.backendStartup.incompleteInstallation.downloadLatest');
  });
});

describe('startup failure texts', () => {
  it.each([
    ['backend_incomplete_installation', 'incompleteInstallation'],
    ['backend_data_migration_failed', 'dataMigration'],
    ['backend_database_newer_than_app', 'databaseNewerThanApp'],
    ['backend_local_data_repair_failed', 'localDataRepair'],
    ['backend_recoverable_database_corruption', 'recoverableDatabaseCorruption'],
    ['backend_transient_concurrent_startup', 'transientConcurrentStartup'],
    ['backend_startup_directory_unavailable', 'startupDirectory'],
    ['backend_host_blocked', 'hostBlocked'],
    ['backend_startup_exited', 'exited'],
    ['backend_startup_port_report_timeout', 'portReportTimeout'],
    ['backend_startup_failed', 'startupFailed'],
  ] as const)('explains %s with its own title and description', (reason, section) => {
    expect(getInstallationIntegrityTitle(echoT, getBackendStartupDialogKind(reason))).toBe(
      `common.backendStartup.${section}.title`
    );
    expect(getBackendStartupFailureDescription(echoT, { reason })).toBe(`common.backendStartup.${section}.description`);
  });

  it('names the installed version when the database is newer than the app', () => {
    const failure = { reason: 'backend_database_newer_than_app', appVersion: '1.0.0' } as const;
    expect(getBackendStartupFailureDescription(echoT, failure)).toBe(
      'common.backendStartup.databaseNewerThanApp.descriptionWithVersion'
    );
  });

  it('names the folder that could not be prepared', () => {
    const t = ((key: string, values?: { folder?: string }) => `${key} ${values?.folder}`) as unknown as typeof echoT;
    const failure = { reason: 'backend_startup_directory_unavailable', startupDirectory: '/Volumes/Gone' } as const;
    expect(getBackendStartupFailureDescription(t, failure)).toBe(
      'common.backendStartup.startupDirectory.descriptionWithFolder /Volumes/Gone'
    );
  });
});

describe('a Host that macOS blocked, and an unusable folder (#187)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    appLanguage.current = 'en';
  });

  it.each([
    ['en-US', 'install.md'],
    ['ko-KR', 'install.ko-KR.md'],
    ['ja-JP', 'install.md'],
  ])('offers the local report and opens the macOS steps without the Host for %s', async (language, page) => {
    appLanguage.current = language;
    // The desktop app without a Host: that is when this window appears, and every request to the Host fails.
    const openWindow = vi.fn();
    const requestHost = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('electronAPI', {});
    vi.stubGlobal('open', openWindow);
    vi.stubGlobal('fetch', requestHost);

    render(<InstallationIntegrityFooter diagnosticsKind='host_blocked' />);

    expect(screen.getByTestId('installation-integrity-report').textContent).toBe(
      'common.backendStartup.hostBlocked.sendDiagnostics'
    );
    expect(screen.queryByTestId('installation-integrity-download')).toBeNull();
    fireEvent.click(screen.getByTestId('installation-integrity-guide'));
    await vi.waitFor(() => expect(openWindow.mock.calls.length + requestHost.mock.calls.length).toBeGreaterThan(0));
    expect(requestHost).not.toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(
      `https://github.com/handochan/aelix-studio/blob/main/docs/guides/studio/${page}#macos`,
      '_blank',
      'noopener,noreferrer'
    );
  });

  // On macOS a closed window leaves the app running, and a new window shows the stored failure again.
  // On Windows and Linux this window has no close button at all.
  it.each(['host_blocked', 'startup_directory', 'port_report_timeout'] as const)(
    'restarts the app from the %s dialog',
    (kind) => {
      restart.mockResolvedValue({ restarted: true, manualRestartRequired: false });
      render(<InstallationIntegrityFooter diagnosticsKind={kind} />);

      const button = screen.getByTestId('installation-integrity-restart');
      expect(button.textContent).toBe('common.tray.restart');
      fireEvent.click(button);
      expect(restart).toHaveBeenCalledOnce();
    }
  );

  it('keeps the guide and the restart out of the other dialogs', () => {
    render(<InstallationIntegrityFooter diagnosticsKind='startup_failed' />);
    expect(screen.queryByTestId('installation-integrity-guide')).toBeNull();
    expect(screen.queryByTestId('installation-integrity-restart')).toBeNull();
  });
});
