/**
 * The installed Studio and the public terminal client on one native session (Studio #30, gate G05).
 *
 * Two writers on one session lose a turn. While one program has the session, the other must refuse to write and
 * say why. Afterwards it must continue from the first one's turn. The client is the unmodified public release in
 * the prepared runtime. It runs a real turn, which the scripted model keeps open for as long as the check needs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { _electron as electron, expect } from '@playwright/test';
import httpBridge from '../../../../tests/e2e/helpers/httpBridge.ts';
import { closeElectron, launchWithIdentity, verifyInstalledBackend } from '../verification.mjs';
import * as client from './terminalClient.mjs';

const { httpGet, httpPost } = httpBridge;
const { REFUSED, REPLIES } = client;
const { python, output } = parseArgs({ options: { python: { type: 'string' }, output: { type: 'string' } } }).values;
const executablePath = process.env.PROVIDER_APP_EXECUTABLE;
assert.ok(python && output && executablePath, 'Use --python, --output and PROVIDER_APP_EXECUTABLE');

const slow = { timeout: 60_000 };
const holder = client.expectedHolder();
const target = `${process.platform}-${process.arch}`;
const report = { status: 'failed', target, stage: 'launch', holder, rechecks: 0, checks: [] };
// Saved at every step, because a launch failure inside Playwright can end this process at once.
const save = () => fs.writeFileSync(path.join(output, 'session-holder.json'), JSON.stringify(report, null, 2) + '\n');
save();
function enter(stage) {
  report.stage = stage;
  save();
}
const passed = (check) => report.checks.push(check);

const sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studio 세션-'));
function folder(...names) {
  const directory = path.join(sandbox, ...names);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}
const [home, agent, workspace] = ['home', 'agent', 'workspace'].map((name) => folder(name));

/** Keep the variables of the system. Drop everything that routes a provider or configures Aelix or Studio. */
function isolatedEnvironment() {
  const foreign =
    /API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|PROXY|^(AELIX|AIONUI|ANTHROPIC|OPENAI|AWS|GOOGLE|GEMINI|AZURE|OPENROUTER)_|^(DEBUG|PATH)$/i;
  const system = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !foreign.test(name))),
    PATH: process.platform === 'win32' ? `${system}\\System32;${system}` : '/usr/bin:/bin',
    HOME: home,
    USERPROFILE: home,
    CFFIXED_USER_HOME: home,
    XDG_CONFIG_HOME: folder('home', 'config'),
    XDG_CACHE_HOME: folder('home', 'cache'),
    APPDATA: folder('home', 'appdata'),
    LOCALAPPDATA: folder('home', 'localappdata'),
    NO_PROXY: '127.0.0.1,localhost',
    AELIX_CODING_AGENT_DIR: agent,
  };
}
const env = isolatedEnvironment();
const settings = { 'update.autoCheck': false, 'network.offlineMode': true };
const encoded = Buffer.from(encodeURIComponent(JSON.stringify(settings))).toString('base64');
fs.writeFileSync(path.join(folder('studio', 'config'), 'aionui-config.txt'), encoded);

const model = await client.startModel();
client.writeAgentFiles(agent, model.baseUrl);
const saw = (prompt) => model.requests.some((request) => request.prompt === prompt);
const markers = (texts) =>
  texts.map((text) => [...Object.entries(REPLIES).flat(), REFUSED].find((marker) => text.includes(marker)) ?? text);

let app;
let page;
let route;
let turn;
let closing = false;

const goTo = (hash) => page.evaluate((value) => (window.location.hash = value), hash);
const shown = (text) => page.getByTestId('message-text-content').filter({ hasText: new RegExp(`^${text}$`) });
const isIdle = async () => {
  const { runtime } = await httpGet(page, route);
  return !runtime?.is_processing && runtime?.turn_id == null;
};

/** Leave the conversation. Studio then gives up the session. */
async function leave() {
  await goTo('/guid');
  await expect(page.getByTestId('guid-send-btn')).toBeVisible(slow);
}

async function send(prompt) {
  await expect(page.getByTestId('sendbox-input')).toBeVisible(slow);
  await page.getByTestId('sendbox-input').fill(prompt);
  await page.getByTestId('sendbox-send-btn').click();
  await expect(shown(REPLIES[prompt])).toHaveCount(1, slow);
  await expect.poll(isIdle, slow).toBe(true);
}

/** Start the client on the session. Without the session it ends by itself. With it, its turn stays open. */
async function clientGetsSession(file) {
  turn = client.startClientTurn({ python, file, workspace, env });
  let ended = false;
  void turn.done.then(() => (ended = true));
  while (!ended && !saw('SESSION_TERMINAL_TURN')) await delay(50);
  return !ended;
}

async function shareOneSession() {
  enter('studio-first-turn');
  await expect
    .poll(async () => JSON.stringify(await httpGet(page, '/api/assistants')), slow)
    .toContain('bare:builtin-aelix');
  const { id } = await httpPost(page, '/api/conversations', {
    name: 'Shared session',
    assistant: { id: 'bare:builtin-aelix' },
    extra: { workspace, custom_workspace: true },
  });
  route = `/api/conversations/${id}`;
  const conversation = `/conversation/${id}`;
  await goTo(conversation);
  await send('SESSION_STUDIO_FIRST');
  const file = client.findSession(home);

  enter('client-while-studio-holds');
  assert.equal(await clientGetsSession(file), false, 'The client wrote to a session that Studio has open');
  const refused = await turn.done;
  assert.equal(refused.code, 1, `The client did not refuse: ${refused.output.slice(-500)}`);
  assert.match(refused.output, /already open/);
  passed('client_refuses_while_studio_has_the_session');

  enter('client-turn');
  await leave();
  // The client refuses for as long as Studio is still letting go.
  const deadline = Date.now() + 60_000;
  while (!(await clientGetsSession(file)))
    assert.ok(!closing && Date.now() < deadline, `Studio never gave up the session: ${(await turn.done).output}`);

  enter('studio-while-client-holds');
  await goTo(conversation);
  const bar = page.getByTestId('session-holder-bar');
  const recheck = bar.getByRole('button');
  await expect(bar).toBeVisible(slow);
  const language = await page.evaluate(() => document.documentElement.lang);
  const locale = path.join('packages/desktop/src/renderer/services/i18n/locales', language, 'conversation.json');
  const texts = JSON.parse(fs.readFileSync(locale, 'utf8')).sessionHolder;
  const checkAgain = async () => {
    report.rechecks++;
    const isAnswer = (response) => new URL(response.url()).pathname === `${route}/runtime/ensure`;
    await Promise.all([page.waitForResponse(isAnswer, slow), recheck.click()]);
    await expect(bar).toContainText(texts.stillHeld, slow);
  };
  // The client proves who it is within 75 ms. A slow runner can miss that, and then the text is the general one.
  for (;;) {
    const kind = await bar.getAttribute('data-holder-kind');
    if (kind === holder) break;
    assert.equal(kind, 'native', 'Studio named the wrong holder');
    assert.ok(report.rechecks < 5, 'Studio never named the terminal client');
    await checkAgain();
  }
  await expect(bar).toContainText(texts[holder].title);
  await expect(bar).toContainText(texts[holder].body);
  await expect(page.getByTestId('sendbox-input')).toBeHidden();
  await page.screenshot({ path: path.join(output, 'session-holder.png') });
  passed(holder === 'cli' ? 'studio_names_the_terminal_client' : 'studio_shows_the_general_text');
  passed('studio_hides_the_input');

  // A window that has not noticed the client yet can still send. The Host must refuse that message for good.
  await httpPost(page, `${route}/messages`, { content: REFUSED }).catch(() => {});
  await expect.poll(isIdle, slow).toBe(true);
  await checkAgain();

  enter('release');
  model.answerClient();
  const finished = await turn.done;
  assert.equal(finished.code, 0, `The client's turn failed: ${finished.output.slice(-500)}`);
  assert.match(finished.output, new RegExp(REPLIES.SESSION_TERMINAL_TURN));
  await recheck.click();
  await expect(bar).toBeHidden(slow);
  await expect(page.getByTestId('sendbox-input')).toBeVisible(slow);
  passed('studio_continues_after_the_client_closes');

  enter('studio-next-turn');
  await leave();
  await goTo(conversation);
  for (const text of ['SESSION_TERMINAL_TURN', REPLIES.SESSION_TERMINAL_TURN])
    await expect(shown(text)).toHaveCount(1, slow);
  passed('client_turn_is_shown_once');
  await send('SESSION_STUDIO_NEXT');
  const [first, second] = Object.entries(REPLIES);
  assert.deepEqual(markers(model.requests.at(-1).history), [...first, ...second]);
  passed('next_turn_builds_on_the_client_turn');

  const session = client.readSession(file);
  assert.deepEqual(markers(session.prompts), Object.keys(REPLIES));
  assert.equal(session.oneLine, true, 'The session file has a second branch, so a turn is lost');
  assert.equal(saw(REFUSED), false);
  passed('session_file_holds_every_turn_once_in_one_line');
}

try {
  const launched = await launchWithIdentity(
    (remaining) =>
      electron.launch({
        executablePath,
        args: [],
        cwd: sandbox,
        env: {
          ...env,
          AIONUI_E2E_TEST: '1',
          AIONUI_E2E_USER_DATA_DIR: path.join(sandbox, 'studio'),
          AIONUI_DISABLE_DEVTOOLS: '1',
          AIONUI_CDP_PORT: '0',
          AIONUI_EXTENSIONS_PATH: folder('extensions'),
          AIONUI_EXTENSION_STATES_FILE: path.join(sandbox, 'extension-states.json'),
        },
        timeout: Math.min(remaining, 60_000),
      }),
    // Intel Mac runners need longer for the first window.
    { launchNumber: 1, record() {}, launchTimeoutMs: target === 'darwin-x64' ? 120_000 : 90_000 }
  );
  app = launched.app;
  verifyInstalledBackend(launched.identity);
  page = await app.firstWindow();
  await page.waitForFunction(() => window.__backendPort > 0, undefined, slow);
  await expect(page.getByTestId('guid-send-btn')).toBeVisible(slow);
  const work = shareOneSession();
  // The limit ends the check while the app and the client can still be closed properly.
  work.catch(() => {});
  await Promise.race([
    work,
    delay(240_000, undefined, { ref: false }).then(() => {
      throw new Error('The check took longer than 240 seconds');
    }),
  ]);
  Object.assign(report, { status: 'passed', stage: 'done' });
} catch (error) {
  report.error = String(error?.message ?? error).slice(0, 2000);
  await page?.screenshot({ path: path.join(output, 'session-holder-failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  closing = true;
  await closeElectron(app);
  turn?.child.kill();
  await model.close();
  save();
  console.log(JSON.stringify(report));
  try {
    if (report.status === 'passed') fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.warn(`Could not remove the temporary profile: ${error.code}`);
  }
}
