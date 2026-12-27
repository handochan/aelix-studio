/** Qualify default-on updates on every actual session, without creating one early. */
import { launchIsolatedElectron } from '../local-run/isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect } from '@playwright/test';
import {
  assertProductionDefaultsPlatform,
  isolatedAppEnvironment,
  PRODUCTION_DEFAULTS,
  studioUpdatesOpen,
} from './startup.mjs';

/** A documentation-only address (RFC 5737): never a Studio Releases URL, never resolved. */
export const UPDATER_PROBE_CONTROL_URL = 'https://192.0.2.1/studio-updater-probe-control';

/** Serialized into Electron's main process; never reads session.defaultSession. */
export function installStartupUpdateProbe({ app, session, webContents, dialog }) {
  globalThis.__studioUpdateRequests = [];
  globalThis.__studioUpdateDialogs = 0;
  dialog.showErrorBox = () => {
    globalThis.__studioUpdateDialogs++;
  };
  const seen = new WeakSet();
  const monitor = (created, reattach = false) => {
    if (!reattach && seen.has(created)) return;
    seen.add(created);
    created.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      const local =
        !['http:', 'https:'].includes(url.protocol) || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (!local) globalThis.__studioUpdateRequests.push(details.url);
      callback({ cancel: !local });
    });
  };
  app.on('session-created', (created) => monitor(created));
  app.on('web-contents-created', (_event, contents) => monitor(contents.session));
  const attachUpdater = () => {
    // The app registers its own handler before creating any BrowserWindow.
    monitor(session.fromPartition('electron-updater', { cache: false }), true);
  };
  const existing = webContents.getAllWebContents();
  for (const contents of existing) monitor(contents.session);
  if (existing.length > 0) attachUpdater();
  else app.once('browser-window-created', attachUpdater);
}

/**
 * Serialized into Electron's main process after the observation window. Sends one request the way
 * electron-updater does (net.request on its partition) so the same run proves the probe still owns
 * that session: an attached probe records the request and cancels it before any connection.
 */
export function sendUpdaterProbeControl({ net, session }, url) {
  return new Promise((resolve) => {
    const request = net.request({ url, session: session.fromPartition('electron-updater', { cache: false }) });
    const timer = setTimeout(() => {
      request.abort();
      resolve({ outcome: 'timeout' });
    }, 15000);
    request.on('response', (response) => {
      clearTimeout(timer);
      resolve({ outcome: 'response', status: response.statusCode });
    });
    request.on('error', (error) => {
      clearTimeout(timer);
      resolve({ outcome: 'error', message: String(error?.message ?? error) });
    });
    request.end();
  });
}

/** Require the same-run positive control, then judge only the app's own requests. */
export function separateProbeControl(evidence) {
  const controls = evidence.requests.filter((address) => address === UPDATER_PROBE_CONTROL_URL);
  assert.equal(controls.length, 1, 'The updater-session positive control must be recorded exactly once');
  assert.equal(evidence.control?.outcome, 'error', 'The probe must cancel the positive control');
  assert.match(evidence.control.message, /ERR_BLOCKED_BY_CLIENT/, 'The probe must cancel the positive control');
  return {
    ...evidence,
    requests: evidence.requests.filter((address) => address !== UPDATER_PROBE_CONTROL_URL),
  };
}

export function verifyStartupUpdateRequests(observed, installedVersion, approvedVersion) {
  const evidence = separateProbeControl(observed);
  const updateCheckExpected = studioUpdatesOpen(installedVersion, approvedVersion);
  const releases = evidence.requests.filter((address) => {
    const url = new URL(address);
    const releasePath =
      url.origin === 'https://github.com'
        ? '/handochan/aelix-studio/releases'
        : url.origin === 'https://api.github.com'
          ? '/repos/handochan/aelix-studio/releases'
          : null;
    return (
      releasePath &&
      (url.pathname === releasePath ||
        url.pathname === releasePath + '.atom' ||
        url.pathname.startsWith(releasePath + '/'))
    );
  });
  assert.deepEqual(evidence.requests, releases, 'Default-on checks must request only Studio Releases');
  if (updateCheckExpected) {
    assert.ok(releases.length > 0, 'Approved default-on startup must request Studio Releases');
  } else {
    assert.equal(releases.length, 0, 'Startup with a closed updater must not request Studio Releases');
  }
  assert.equal(evidence.errorDialogs, 0, 'Blocked startup checks must not display error dialogs');
  return { updateCheckExpected, updateRequests: releases, probeControl: 'recorded-and-cancelled' };
}

async function main() {
  assertProductionDefaultsPlatform();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-default-updates-'));
  const output = process.argv[2];
  const report = {
    schema: 'aelix-studio.default-update-check/1',
    status: 'failed',
    automaticCheckSetting: 'absent-default-on',
    networkBlocked: true,
    credentials: false,
  };
  let app;
  try {
    const env = isolatedAppEnvironment(root);
    for (const key of [
      'HOME',
      'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME',
      'APPDATA',
      'LOCALAPPDATA',
      'AELIX_CODING_AGENT_DIR',
      'AELIX_CODING_AGENT_SESSION_DIR',
    ])
      fs.mkdirSync(env[key], { recursive: true });
    app = await launchIsolatedElectron(
      electron,
      {
        executablePath: process.env.PROVIDER_APP_EXECUTABLE,
        env,
        cwd: root,
        timeout: 60000,
      },
      root,
      PRODUCTION_DEFAULTS
    );
    await app.evaluate(installStartupUpdateProbe);
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__backendPort > 0, undefined, { timeout: 60000 });
    await expect(page.getByTestId('guid-send-btn')).toBeVisible({ timeout: 30000 });
    // Exercise the installed app's own local dictionary handler in a fresh session.
    report.spelling = await app.evaluate(async ({ session, BrowserWindow }) => {
      if (process.platform !== 'linux') return { scope: 'native-not-probed' };
      const created = session.fromPartition('offline-spellcheck-' + Date.now());
      let timer;
      const initialized = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Installed local dictionary timeout')), 20000);
        created.once('spellcheck-dictionary-initialized', () => {
          clearTimeout(timer);
          resolve();
        });
        created.once('spellcheck-dictionary-download-failure', () => {
          clearTimeout(timer);
          reject(new Error('Installed local dictionary failed'));
        });
      });
      created.setSpellCheckerLanguages(['en-US']);
      const window = new BrowserWindow({
        show: false,
        webPreferences: { session: created, spellcheck: true, nodeIntegration: true, contextIsolation: false },
      });
      try {
        await Promise.all([window.loadURL('data:text/html,<textarea>helooo</textarea>'), initialized]);
        const words = await window.webContents.executeJavaScript(
          "({wrong:require('electron').webFrame.isWordMisspelled('helooo'),correct:require('electron').webFrame.isWordMisspelled('hello'),suggestions:require('electron').webFrame.getWordSuggestions('helooo')})"
        );
        if (!words.wrong || words.correct || !words.suggestions.includes('hello'))
          throw new Error('Installed spelling correction mismatch');
        return { scope: 'installed-linux', loaded: true, corrected: true };
      } finally {
        clearTimeout(timer);
        window.destroy();
      }
    });
    await page.waitForTimeout(7000);
    const control = await app.evaluate(sendUpdaterProbeControl, UPDATER_PROBE_CONTROL_URL);
    const evidence = await app.evaluate(() => ({
      requests: globalThis.__studioUpdateRequests,
      errorDialogs: globalThis.__studioUpdateDialogs,
    }));
    evidence.control = control;
    report.probeControlResult = control;
    report.observedHosts = [
      ...new Set(evidence.requests.filter((url) => url !== UPDATER_PROBE_CONTROL_URL).map((url) => new URL(url).host)),
    ];
    report.installedVersion = await app.evaluate(({ app }) => app.getVersion());
    const sourceVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    assert.equal(report.installedVersion, sourceVersion, 'Expected the product version from the audited source');
    Object.assign(
      report,
      verifyStartupUpdateRequests(evidence, report.installedVersion, process.env.STUDIO_APPROVED_UPDATE_VERSION)
    );
    report.errorDialogs = evidence.errorDialogs;
    report.status = 'passed';
  } catch (error) {
    report.errorKind = error?.name ?? 'Error';
    throw error;
  } finally {
    await app?.close();
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
