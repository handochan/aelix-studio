/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BackendStartupFailureInfo, BackendStartupFailureReason } from '@/common/types/platform/electron';
import { act, cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/renderer/services/feedback/submitFeedbackReport', () => ({ submitFeedbackReport: vi.fn() }));

import BackendStartupGate from '@/renderer/components/layout/BackendStartupGate';
import { BackendStartupFailureDialog } from '@/renderer/components/layout/InstallationIntegrityDialog';

type Bridge = NonNullable<Window['__backendStartupBridge']>;

// Install a controllable backend-startup bridge so the test can drive the exact
// ready/exit pushes the main process would send over `backend-startup-state`.
function installBridge(initial: BackendStartupFailureInfo | null): {
  push: (next: BackendStartupFailureInfo | null) => void;
} {
  let listener: ((state: BackendStartupFailureInfo | null) => void) | undefined;
  const bridge: Bridge = {
    getState: () => initial,
    subscribe: (callback) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
  };
  window.__backendStartupBridge = bridge;
  return {
    push: (next) =>
      act(() => {
        listener?.(next);
      }),
  };
}

const gateProps = {
  renderStarting: () => <div data-testid='view-starting' />,
  renderFailure: (failure: BackendStartupFailureInfo) => <div data-testid='view-failure'>{failure.reason}</div>,
  renderApp: () => <div data-testid='view-app' />,
};

afterEach(() => {
  cleanup();
  delete window.__backendStartupBridge;
  delete window.__backendStartupFailure;
});

describe('BackendStartupGate — lifecycle-driven view switching (AC-4 / AC-11)', () => {
  it('AC-4: shows the starting view while pending-slow, then auto-switches to the App on a ready (null) push', () => {
    const { push } = installBridge({ reason: 'backend_startup_pending_slow' });

    render(<BackendStartupGate {...gateProps} />);

    // Process alive but not ready → benign starting view, App not mounted.
    expect(screen.getByTestId('view-starting')).toBeTruthy();
    expect(screen.queryByTestId('view-app')).toBeNull();

    // Backend became ready: main process pushes null → gate switches to App
    // automatically, with no manual restart, and stops rendering the starting view.
    push(null);

    expect(screen.getByTestId('view-app')).toBeTruthy();
    expect(screen.queryByTestId('view-starting')).toBeNull();
  });

  it('switches the starting view to the honest-failure view when the process later exits', () => {
    const { push } = installBridge({ reason: 'backend_startup_pending_slow' });

    render(<BackendStartupGate {...gateProps} />);
    expect(screen.getByTestId('view-starting')).toBeTruthy();

    // pending-slow → exited: gate must move to the failure view, not the App.
    push({ reason: 'backend_startup_exited' });

    const failure = screen.getByTestId('view-failure');
    expect(failure.textContent).toBe('backend_startup_exited');
    expect(screen.queryByTestId('view-starting')).toBeNull();
    expect(screen.queryByTestId('view-app')).toBeNull();
  });

  it('renders the App when there is no startup failure state', () => {
    installBridge(null);

    render(<BackendStartupGate {...gateProps} />);

    expect(screen.getByTestId('view-app')).toBeTruthy();
    expect(screen.queryByTestId('view-starting')).toBeNull();
    expect(screen.queryByTestId('view-failure')).toBeNull();
  });
});

describe('BackendStartupGate — port report timeout is fatal (Sentry 136646113)', () => {
  it('shows the failure view for backend_startup_port_report_timeout', () => {
    installBridge({ reason: 'backend_startup_port_report_timeout' });

    render(<BackendStartupGate {...gateProps} />);

    expect(screen.getByTestId('view-failure').textContent).toBe('backend_startup_port_report_timeout');
    expect(screen.queryByTestId('view-app')).toBeNull();
    expect(screen.queryByTestId('view-starting')).toBeNull();
  });
});

// Sentry ELECTRON-31Z — a database from a newer AionUi (downgrade) is a fatal
// startup reason: the gate must block the App and show the failure dialog, not
// fall through to the normal UI on top of a dead backend.
describe('BackendStartupGate — database newer than app is fatal (Sentry ELECTRON-31Z)', () => {
  it('shows the failure view for backend_database_newer_than_app', () => {
    installBridge({ reason: 'backend_database_newer_than_app' });

    render(<BackendStartupGate {...gateProps} />);

    expect(screen.getByTestId('view-failure').textContent).toBe('backend_database_newer_than_app');
    expect(screen.queryByTestId('view-app')).toBeNull();
    expect(screen.queryByTestId('view-starting')).toBeNull();
  });
});

// Without a Host nothing in the App works, so it must not open for any failure (#187). This renders the
// real dialog, as main.tsx does.
describe('BackendStartupGate — every failure is explained', () => {
  // `satisfies` makes a new reason a type error here until it is listed with its text.
  const sections = {
    backend_incompatible_runtime: 'incompatibleRuntime',
    backend_incomplete_installation: 'incompleteInstallation',
    backend_package_architecture_mismatch: 'packageArchitectureMismatch',
    backend_data_migration_failed: 'dataMigration',
    backend_database_newer_than_app: 'databaseNewerThanApp',
    backend_local_data_repair_failed: 'localDataRepair',
    backend_recoverable_database_corruption: 'recoverableDatabaseCorruption',
    backend_transient_concurrent_startup: 'transientConcurrentStartup',
    backend_startup_directory_unavailable: 'startupDirectory',
    backend_host_blocked: 'hostBlocked',
    backend_startup_exited: 'exited',
    backend_startup_port_report_timeout: 'portReportTimeout',
    backend_startup_failed: 'startupFailed',
  } satisfies Record<Exclude<BackendStartupFailureReason, 'backend_startup_pending_slow'>, string>;

  it.each(Object.entries(sections))('shows its own text instead of the App for %s', (reason, section) => {
    installBridge({ reason: reason as BackendStartupFailureReason });

    render(
      <BackendStartupGate
        {...gateProps}
        renderFailure={(failure) => <BackendStartupFailureDialog failure={failure} />}
      />
    );

    expect(document.body.textContent).toContain(`common.backendStartup.${section}.title`);
    expect(document.body.textContent).toContain(`common.backendStartup.${section}.description`);
    expect(screen.queryByTestId('view-app')).toBeNull();
  });
});
