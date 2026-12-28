/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { chromium, expect, test, type Browser, type Locator } from '@playwright/test';
import { build } from 'esbuild';
import { createGenerator } from 'unocss';
import type { RunningInputNotice } from '@/renderer/pages/conversation/runtime/RunningInput/notices';
import unoConfig from '../../../../../uno.config';

// Renders the real notices and status bar through RunningInputStack, the layout AcpSendBox
// uses, with the app's CSS, then hit-tests every action at its center. jsdom has no layout,
// so this runs in Chromium.
const ENTRY = `
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import '@arco-design/web-react/es/_util/react-19-adapter';
import '@arco-design/web-react/dist/css/arco.css';
import '@/renderer/styles/arco-override.css';
import '@/renderer/styles/themes/index.css';
import ThoughtDisplay from '@/renderer/components/chat/ThoughtDisplay';
import { RunningInputNotices, RunningInputStack } from '@/renderer/pages/conversation/runtime/RunningInput';

const clicks = (window.__clicks = []);
const record = (name) => () => clicks.push(name);
const legacy = location.hash === '#legacy';
document.documentElement.setAttribute('data-theme', 'light');
document.documentElement.setAttribute('data-color-scheme', 'default');
void i18next.use(initReactI18next).init({ lng: 'en-US', resources: { 'en-US': { translation: {} } } });

const target = { bindingId: 'b', turnId: 't', mode: 'steer', hostTurnId: 'h' };
const image = {
  original: { width: 64, height: 1, bytes: 120 },
  sent: { width: 64, height: 1, bytes: 120, sha256: 'a'.repeat(64) },
  downscaled: false,
  orientationOnly: false,
};
const images = {
  modes: ['steer'],
  submission: { ...target, requestId: 'blocked', status: 'blocked', reason: 'model-text-only', allowPathOnly: true },
  receipts: [
    { receipt: { ...target, requestId: 'unknown', status: 'unknown', pixels: { images: [image], estimatedLineBytes: 300 } }, phase: 'active', canLookup: true },
  ],
  preview: () => undefined,
  dismissSubmission: record('dismiss-submission'),
  cancelPreparation: () => {},
  submitPaths: async () => 'sent',
};
const turns = Array.from({ length: 8 }, (_, turn) => ({
  kind: 'queued',
  key: 'turn-' + turn,
  requestIds: ['short-' + turn, 'long-' + turn],
  texts: [
    { requestId: 'short-' + turn, text: 'Turn ' + turn },
    { requestId: 'long-' + turn, text: 'A long message. '.repeat(60) },
  ],
  modes: ['steer'],
  phase: turn === 7 ? 'active' : 'ended',
}));
// The test shows one step after the other.
const Live = (actions) => {
  const [shown, show] = React.useState({ notices: [], images: undefined });
  // Draw every step, or React may show two of them at once.
  window.__show = (next) => flushSync(() => show(next));
  return React.createElement(RunningInputNotices, { ...actions, ...shown });
};
const notices = React.createElement(location.hash === '#live' ? Live : RunningInputNotices, {
  notices: location.hash === '#turns' ? turns : [],
  images: location.hash === '#turns' ? undefined : images,
  onDismiss: record('dismiss-receipt'),
  onCheck: record('check'),
  onSendPaths: record('send-paths'),
});
const status = React.createElement(ThoughtDisplay, { running: true, statusText: 'Running' });
const composer = React.createElement('div', { className: 'relative z-10 rd-20px bg-base', style: { height: 96 } });
createRoot(document.getElementById('root')).render(
  React.createElement(
    'div',
    { className: 'flex flex-col', style: { width: 720, margin: '160px auto 0' } },
    // The control case places the notices after the bar to prove the hit test detects covering.
    ...(legacy ? [status, notices, composer] : [React.createElement(RunningInputStack, { notices }, status), composer])
  )
);
`;

let server: Server;
let browser: Browser;
let origin: string;

test.beforeAll(async () => {
  const root = resolve('.');
  const bundle = await build({
    stdin: { contents: ENTRY, resolveDir: root, loader: 'tsx', sourcefile: 'runningImageNotices.tsx' },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outdir: 'out',
    jsx: 'automatic',
    write: false,
    tsconfig: resolve(root, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.AIONUI_MULTI_INSTANCE': '""' },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  const script = bundle.outputFiles.find(({ path }) => path.endsWith('.js'))!.text;
  const styles = bundle.outputFiles.find(({ path }) => path.endsWith('.css'))?.text ?? '';
  const uno = await createGenerator(unoConfig);
  const { css } = await uno.generate(script);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${styles}\n${css}</style></head><body><div id="root"></div><script type="module">${script.replaceAll('</script', '<\\/script')}</script></body></html>`;
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

/** Returns whether the element under the control's center belongs to that control. */
function hitsCenter(control: Locator) {
  return control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return !!hit && element.contains(hit);
  });
}

test('running image notices stay clickable above the running status bar', async () => {
  const page = await browser.newPage();
  await page.goto(origin);
  await expect(page.getByTestId('running-image-submission')).toBeVisible();
  const sendPaths = page.getByRole('button', { name: 'acp.runningInput.images.sendPaths' });
  const check = page.getByRole('button', { name: 'acp.runningInput.images.checkResult' });
  const dismiss = page.getByRole('button', { name: 'acp.runningInput.dismiss' });
  expect(await Promise.all([sendPaths, check, dismiss.nth(0), dismiss.nth(1)].map(hitsCenter))).toEqual([
    true,
    true,
    true,
    true,
  ]);

  // Real pointer clicks, not keyboard activation.
  await sendPaths.click();
  await check.click();
  await dismiss.nth(1).click();
  expect(await page.evaluate(() => (window as Window & { __clicks?: string[] }).__clicks)).toEqual([
    'send-paths',
    'check',
    'dismiss-receipt',
  ]);
  await page.close();
});

test('the status bar covers notices placed after it (control for the regression)', async () => {
  const page = await browser.newPage();
  await page.goto(origin + '#legacy');
  await expect(page.getByTestId('running-image-submission')).toBeVisible();
  expect(await hitsCenter(page.getByRole('button', { name: 'acp.runningInput.images.sendPaths' }))).toBe(false);
  await page.close();
});

test('notices of many turns leave room for the chat, and the current one comes first', async () => {
  const page = await browser.newPage({ viewport: { width: 760, height: 664 } });
  await page.goto(origin + '#turns');
  const texts = page.getByTestId('running-input-text');
  await expect(texts).toHaveCount(16);
  const block = (await page.getByTestId('running-input-notices').boundingBox())!;
  // 30% of the window, and the margin below.
  expect(block.height).toBeLessThanOrEqual(0.3 * 664 + 6.5);

  const isInside = (text: Locator) =>
    text.evaluate((element) => {
      const area = element.closest('[data-testid=running-input-notices]')!.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return box.top >= area.top && box.bottom <= area.bottom;
    });
  /** The lower edge fades while more follows. */
  const fade = () =>
    texts.first().evaluate((element) => {
      const list = element.closest('[data-testid=running-input-notice]')!.parentElement!;
      return getComputedStyle(list).maskImage.match(/([\d.]+)px/)?.[1];
    });
  await expect(texts.first()).toContainText('Turn 7');
  await expect(texts.nth(2)).toContainText('Turn 6');
  expect(await isInside(texts.first())).toBe(true);
  // A turn that has ended takes one line for each message. The others are reached by scrolling.
  expect((await texts.nth(1).boundingBox())!.height).toBe(36);
  expect((await texts.nth(3).boundingBox())!.height).toBe(18);
  expect(await isInside(texts.last())).toBe(false);
  expect(await fade()).toBe('20');
  expect(await hitsCenter(page.getByRole('button', { name: 'acp.runningInput.dismissAll' }))).toBe(true);
  await texts.last().scrollIntoViewIfNeeded();
  expect(await isInside(texts.last())).toBe(true);
  await expect.poll(fade).toBe('0');

  // Without anything to scroll, nothing fades.
  await page.setViewportSize({ width: 760, height: 4000 });
  await expect.poll(fade).toBe('0');
  await page.close();
});

test('what the notices have just told is in view', async () => {
  const page = await browser.newPage({ viewport: { width: 760, height: 664 } });
  await page.goto(origin + '#live');
  // Something behind the list that must not move with it.
  await page.evaluate(() => (document.body.style.minHeight = '3000px'));
  const show = (notices: RunningInputNotice[], images: object[] = []) =>
    page.evaluate(
      ([rows, receipts]) =>
        (window as unknown as { __show: (shown: object) => void }).__show({
          notices: rows,
          images: { modes: [], receipts, preview: () => undefined },
        }),
      [notices, images] as const
    );
  const queued = (turn: string, count: number, phase: 'active' | 'ended' | 'stopped'): RunningInputNotice => ({
    kind: 'queued',
    key: `${turn}:${phase}`,
    requestIds: Array.from({ length: count }, (_, index) => `${turn}-${index}`),
    texts: Array.from({ length: count }, (_, index) => ({
      requestId: `${turn}-${index}`,
      text: `${turn} ${index} `.repeat(40),
    })),
    modes: ['steer'],
    phase,
  });
  const single = (kind: 'pending' | 'unknown', id: string): RunningInputNotice => ({
    kind,
    key: id,
    requestIds: [id],
    texts: [{ requestId: id, text: id }],
    mode: 'steer',
  });
  const refused: RunningInputNotice = {
    kind: 'rejected',
    key: 'refused',
    requestIds: ['refused'],
    texts: [],
    mode: 'steer',
    reason: 'rate-limited',
  };
  /** Completely in the part of the list that is on screen, and not in its faded edge. */
  const isInView = (part: Locator) =>
    part.evaluate((element) => {
      const list = [...document.querySelectorAll('[data-testid=running-input-notices] div')].find(
        (candidate) => getComputedStyle(candidate).overflowY === 'auto'
      )!;
      const area = list.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const fade = Number(getComputedStyle(list).maskImage.match(/([\d.]+)px/)?.[1]);
      return box.top >= area.top - 0.5 && box.bottom <= area.bottom - fade + 0.5;
    });
  const notice = (kind: string) => page.locator(`[data-testid=running-input-notice][data-kind=${kind}]`);
  const text = (content: string) => page.getByTestId('running-input-text').filter({ hasText: content });

  for (let count = 1; count <= 9; count += 1) {
    await show([queued('first', count - 1, 'active'), single('pending', 'on its way')].slice(count === 1 ? 1 : 0));
    expect(await isInView(notice('pending'))).toBe(true);
    await show([queued('first', count, 'active')]);
    expect(await isInView(text(`first ${count - 1}`))).toBe(true);
  }
  await show([queued('first', 9, 'active'), refused]);
  expect(await isInView(notice('rejected'))).toBe(true);
  await show([queued('first', 9, 'active'), refused, single('unknown', 'lost')]);
  expect(await isInView(notice('unknown'))).toBe(true);
  expect(await hitsCenter(page.getByRole('button', { name: 'acp.runningInput.check' }))).toBe(true);

  // A Stop concerns the whole turn, so its first line has to be there.
  await show([queued('first', 9, 'stopped'), refused, single('unknown', 'lost')]);
  expect(await isInView(page.getByText('acp.runningInput.queuedStopped'))).toBe(true);

  // The running turn stands above the stopped ones.
  const stopped = ['first', 'second', 'third'].map((turn) => queued(turn, 2, 'stopped'));
  await show([...stopped, queued('fourth', 1, 'active')]);
  await expect(page.getByTestId('running-input-text').first()).toContainText('fourth 0');
  expect(await isInView(text('fourth 0'))).toBe(true);

  // The end of a turn does not push a refusal away.
  await show([queued('fifth', 9, 'active')]);
  await show([queued('fifth', 9, 'active'), refused]);
  expect(await isInView(notice('rejected'))).toBe(true);
  await show([queued('fifth', 9, 'ended'), refused]);
  expect(await isInView(notice('rejected'))).toBe(true);

  const image = { width: 64, height: 1, bytes: 120, sha256: 'a'.repeat(64) };
  const pixels = {
    images: [{ original: image, sent: image, downscaled: false, orientationOnly: false }],
    estimatedLineBytes: 300,
  };
  const receipt = { bindingId: 'b', turnId: 't', mode: 'steer', requestId: 'image', status: 'queued', pixels };
  await show([queued('sixth', 9, 'active')]);
  await show([queued('sixth', 9, 'active')], [{ receipt, phase: 'active', canLookup: true }]);
  expect(await isInView(page.locator('[data-testid=running-input-notice][data-images]'))).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.close();
});
