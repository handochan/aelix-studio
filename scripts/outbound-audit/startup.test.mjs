import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { makeScratchRoot } from '../local-run/isolation.mjs';
import { assertProductionDefaultsPlatform, isolatedAppEnvironment } from './startup.mjs';

test('production startup does not inherit credentials, proxies, test overrides or network-disable test guards', (t) => {
  const root = makeScratchRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const environment = isolatedAppEnvironment(root, {
    HOME: '/real/home',
    PATH: '/developer/tools',
    OPENAI_API_KEY: 'synthetic-key',
    SENTRY_DSN: 'synthetic-dsn',
    AELIX_AUTH_PATH: '/real/auth.json',
    HTTP_PROXY: 'http://proxy.invalid',
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    AIONUI_E2E_TEST: '1',
    AIONUI_DISABLE_AUTO_UPDATE: '1',
  });
  for (const key of [
    'OPENAI_API_KEY',
    'SENTRY_DSN',
    'HTTP_PROXY',
    'CI',
    'GITHUB_ACTIONS',
    'AIONUI_E2E_TEST',
    'AIONUI_DISABLE_AUTO_UPDATE',
    'AIONUI_E2E_USER_DATA_DIR',
    'AIONUI_DATA_DIR',
    'AIONUI_LOG_DIR',
  ]) {
    assert.equal(environment[key], undefined);
  }
  assert.equal(environment.HOME, path.join(fs.realpathSync(root), 'home'));
  assert.equal(environment.AELIX_AUTH_PATH, path.join(root, 'agent', 'auth.json'));
});

test('refuses a production-defaults audit on Windows, where Electron ignores the scratch profile', () => {
  assert.throws(() => assertProductionDefaultsPlatform('win32'), /Windows Electron/);
  assert.doesNotThrow(() => assertProductionDefaultsPlatform('linux'));
});

test('preserves only the display transport and OS runtime required to launch an installed app', (t) => {
  const root = makeScratchRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const environment = isolatedAppEnvironment(root, {
    DISPLAY: ':99',
    XAUTHORITY: '/owned/xauth',
    SystemRoot: 'C:\\Windows',
    UNRELATED: 'ignored',
  });
  assert.equal(environment.DISPLAY, ':99');
  assert.equal(environment.XAUTHORITY, '/owned/xauth');
  assert.equal(environment.SystemRoot, 'C:\\Windows');
  assert.equal(environment.UNRELATED, undefined);
});

test('update measurement follows private and future sessions without creating a default session', async () => {
  const { installStartupUpdateProbe } = await import('./startupUpdates.mjs');
  const handlers = new Map();
  const callbacks = [];
  const createSession = () => ({ webRequest: { onBeforeRequest: (handler) => callbacks.push(handler) } });
  const existing = createSession();
  const updater = createSession();
  const api = {
    app: { on: (name, handler) => handlers.set(name, handler) },
    session: {
      fromPartition: (partition) => {
        assert.equal(partition, 'electron-updater');
        return updater;
      },
    },
    webContents: { getAllWebContents: () => [{ session: existing }] },
    dialog: {},
  };
  installStartupUpdateProbe(api);
  handlers.get('session-created')(createSession());
  handlers.get('web-contents-created')({}, { session: existing });
  assert.equal(callbacks.length, 3);
  let decision;
  callbacks[1]({ url: 'https://github.com/handochan/aelix-studio/releases.atom' }, (value) => {
    decision = value;
  });
  assert.deepEqual(decision, { cancel: true });
  assert.deepEqual(globalThis.__studioUpdateRequests, ['https://github.com/handochan/aelix-studio/releases.atom']);
});

const blockedControl = { outcome: 'error', message: 'net::ERR_BLOCKED_BY_CLIENT' };

async function controlledEvidence(requests, errorDialogs = 0) {
  const { UPDATER_PROBE_CONTROL_URL } = await import('./startupUpdates.mjs');
  return { requests: [...requests, UPDATER_PROBE_CONTROL_URL], errorDialogs, control: blockedControl };
}

test('the first Beta and unapproved follow-up builds must stay silent', async () => {
  const { verifyStartupUpdateRequests } = await import('./startupUpdates.mjs');
  const evidence = await controlledEvidence([]);
  const firstBeta = verifyStartupUpdateRequests(evidence, '0.1.0-beta.1', '0.1.0-beta.1');
  assert.deepEqual(firstBeta, {
    updateCheckExpected: false,
    updateRequests: [],
    probeControl: 'recorded-and-cancelled',
  });
  assert.equal(verifyStartupUpdateRequests(evidence, '0.1.0-beta.2', '').updateCheckExpected, false);
  const requestedRelease = await controlledEvidence(['https://github.com/handochan/aelix-studio/releases.atom']);
  assert.throws(() => verifyStartupUpdateRequests(requestedRelease, '0.1.0-beta.1', '0.1.0-beta.1'), /closed updater/);
});

test('an empty request list passes only with the same-run updater-session positive control', async () => {
  const { UPDATER_PROBE_CONTROL_URL, verifyStartupUpdateRequests } = await import('./startupUpdates.mjs');
  const verify = (evidence) => verifyStartupUpdateRequests(evidence, '0.1.0-beta.1', '');
  // A detached probe records nothing, not even the control.
  assert.throws(() => verify({ requests: [], errorDialogs: 0, control: blockedControl }), /positive control/);
  // A control that reached the network was not intercepted by the probe.
  for (const control of [
    { outcome: 'error', message: 'net::ERR_CONNECTION_TIMED_OUT' },
    { outcome: 'response', status: 200 },
    { outcome: 'timeout' },
  ]) {
    assert.throws(
      () => verify({ requests: [UPDATER_PROBE_CONTROL_URL], errorDialogs: 0, control }),
      /cancel the positive control/
    );
  }
  assert.throws(
    () =>
      verify({
        requests: [UPDATER_PROBE_CONTROL_URL, UPDATER_PROBE_CONTROL_URL],
        errorDialogs: 0,
        control: blockedControl,
      }),
    /exactly once/
  );
  assert.equal(new URL(UPDATER_PROBE_CONTROL_URL).hostname, '192.0.2.1');
});

test('the positive control mirrors electron-updater on its own partition', async () => {
  const { UPDATER_PROBE_CONTROL_URL, sendUpdaterProbeControl } = await import('./startupUpdates.mjs');
  const updater = {};
  let options;
  const listeners = new Map();
  const net = {
    request: (value) => {
      options = value;
      return {
        on: (name, listener) => listeners.set(name, listener),
        end: () => listeners.get('error')(new Error('net::ERR_BLOCKED_BY_CLIENT')),
        abort: () => {},
      };
    },
  };
  const session = {
    fromPartition: (partition, settings) => {
      assert.equal(partition, 'electron-updater');
      assert.deepEqual(settings, { cache: false });
      return updater;
    },
  };
  assert.deepEqual(await sendUpdaterProbeControl({ net, session }, UPDATER_PROBE_CONTROL_URL), blockedControl);
  assert.equal(options.url, UPDATER_PROBE_CONTROL_URL);
  assert.equal(options.session, updater);
});

test('an approved build still requires a Studio Releases request and forbids other traffic or dialogs', async () => {
  const { verifyStartupUpdateRequests } = await import('./startupUpdates.mjs');
  const version = '0.1.0-beta.2';
  const verify = async (requests, errorDialogs = 0) =>
    verifyStartupUpdateRequests(await controlledEvidence(requests, errorDialogs), version, version);
  const release = 'https://github.com/handochan/aelix-studio/releases.atom';
  assert.deepEqual(await verify([release]), {
    updateCheckExpected: true,
    updateRequests: [release],
    probeControl: 'recorded-and-cancelled',
  });
  await assert.rejects(() => verify([]), /must request Studio Releases/);
  await assert.rejects(
    () => verify([release, 'https://github.example/handochan/aelix-studio/releases']),
    /only Studio Releases/
  );
  await assert.rejects(() => verify([release], 1), /error dialogs/);
});

test('the audit mirrors the app update policy for the first Beta and approved follow-ups', async () => {
  const { studioUpdatesOpen } = await import('./startup.mjs');
  assert.equal(studioUpdatesOpen('0.1.0-beta.1', '0.1.0-beta.1'), false);
  assert.equal(studioUpdatesOpen('0.1.0-beta.2', undefined), false);
  assert.equal(studioUpdatesOpen('0.1.0-beta.2', '0.1.0-beta.3'), false);
  assert.equal(studioUpdatesOpen('0.1.0-beta.2', '0.1.0-beta.2'), true);
});
