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
