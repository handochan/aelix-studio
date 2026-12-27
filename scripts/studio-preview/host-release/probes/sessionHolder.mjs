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
import enConversation from '../../../../packages/desktop/src/renderer/services/i18n/locales/en-US/conversation.json' with { type: 'json' };
import httpBridge from '../../../../tests/e2e/helpers/httpBridge.ts';
import { isolatedEnvironment, launchIsolatedElectron } from '../../../local-run/isolation.mjs';
import { boundedWait, closeElectron, launchWithIdentity, verifyInstalledBackend } from '../verification.mjs';
import * as client from './terminalClient.mjs';

const { httpGet, httpPost } = httpBridge;
const { REFUSED, REPLIES } = client;
const { python, output } = parseArgs({ options: { python: { type: 'string' }, output: { type: 'string' } } }).values;
const executablePath = process.env.PROVIDER_APP_EXECUTABLE;
assert.ok(python && output && executablePath, 'Use --python, --output and PROVIDER_APP_EXECUTABLE');

const slow = { timeout: 60_000 };
const target = `${process.platform}-${process.arch}`;
const report = {
  status: 'failed',
  target,
  stage: 'launch',
  /** Whom Studio must name while the client has the session. "native" is the general text. */
  holder: client.expectedHolder(),
  rechecks: 0,
  checks: [],
  startedAtSecond: {},
};
// Saved at every step, because a launch failure inside Playwright can end this process at once.
const save = () => fs.writeFileSync(path.join(output, 'session-holder.json'), JSON.stringify(report, null, 2) + '\n');
save();
function enter(stage) {
  report.stage = stage;
  report.startedAtSecond[stage] = Math.round(performance.now() / 1000);
  save();
}
const passed = (check) => report.checks.push(check);
function fail(error) {
  report.status = 'failed';
  report.error ??= String(error?.message ?? error).slice(0, 2000);
  process.exitCode = 1;
}

// Ubuntu's default (0002) lets the group write to new folders. Native then does not trust the session's own folder.
process.umask(0o022);
const sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studio 세션-'));
function folder(...names) {
  const directory = path.join(sandbox, ...names);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}
const [agent, workspace] = [folder('agent'), folder('workspace')];

// Both programs share one scratch home. Drop everything that routes a provider or configures Aelix or Studio.
const foreign =
  /API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|PROXY|^(AELIX|AIONUI|ANTHROPIC|OPENAI|AWS|GOOGLE|GEMINI|AZURE|OPENROUTER)_|^(DEBUG|PATH)$/i;
const system = process.env.SystemRoot ?? process.env.SYSTEMROOT;
const env = isolatedEnvironment(
  sandbox,
  {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !foreign.test(name))),
    PATH: process.platform === 'win32' ? `${system}\\System32;${system}` : '/usr/bin:/bin',
    NO_PROXY: '127.0.0.1,localhost',
    AELIX_CODING_AGENT_DIR: agent,
  },
  { overrides: false }
);
const settings = { 'update.autoCheck': false, 'network.offlineMode': true, language: 'en-US' };
const encoded = Buffer.from(encodeURIComponent(JSON.stringify(settings))).toString('base64');
fs.writeFileSync(path.join(folder('studio', 'config'), 'aionui-config.txt'), encoded);

const model = await client.startModel();
client.writeAgentFiles(agent, model.baseUrl);
const requestFor = (prompt) => model.requests.find((request) => request.prompt === prompt);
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
const stored = async (type) =>
  (await httpGet(page, `${route}/messages?limit=100`)).items.filter((message) => message.type === type);

/** The turn of the client: its prompt and its reply, each once. */
async function clientTurnIsShownOnce() {
  for (const text of ['SESSION_TERMINAL_TURN', REPLIES.SESSION_TERMINAL_TURN])
    await expect(shown(text)).toHaveCount(1, slow);
}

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
  while (!ended && !requestFor('SESSION_TERMINAL_TURN')) await delay(50);
  return !ended;
}

async function shareOneSession() {
  enter('start-page');
  await page.waitForFunction(() => window.__backendPort > 0, undefined, slow);
  await expect(page.getByTestId('guid-send-btn')).toBeVisible(slow);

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
  const file = client.findSession(env.HOME);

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
  const copy = enConversation.sessionHolder;
  const checkAgain = async () => {
    report.rechecks++;
    const isAnswer = (response) => new URL(response.url()).pathname === `${route}/runtime/ensure`;
    await Promise.all([page.waitForResponse(isAnswer, slow), recheck.click()]);
    await expect(bar).toContainText(copy.stillHeld, slow);
  };
  // Native decides whether it can name a holder on this machine, so ask it without Studio. It also depends on folders
  // of the account, whatever HOME says, and this check must not change those.
  if (report.holder === 'cli') {
    report.proof = await client.askNative({ python, file, env });
    if (!client.mustNameClient(report.proof)) report.holder = 'native';
  }
  const named = () => bar.getAttribute('data-holder-kind');
  // The client has 75 ms to prove itself to Studio's agent. A slow runner can miss that now and then.
  while (report.holder === 'cli' && (await named()) === 'native') {
    const proved = `the client proved itself to native in ${report.proof.milliseconds} ms`;
    assert.ok(report.rechecks < 5, `Studio never named the terminal client, but ${proved}`);
    await checkAgain();
  }
  assert.equal(await named(), report.holder, 'Studio named the wrong holder');
  for (const text of [copy[report.holder].title, copy[report.holder].body])
    await expect(bar.getByText(text, { exact: true })).toBeVisible();
  await expect(page.getByTestId('sendbox-input')).toBeHidden();
  await page.screenshot({ path: path.join(output, 'session-holder.png') });
  passed(report.holder === 'cli' ? 'studio_names_the_terminal_client' : 'studio_shows_the_general_text');
  passed('studio_hides_the_input');

  // A window that has not noticed the client yet can still send. The Host accepts the message, but must refuse its
  // turn for good. The notice that it stores proves that the message got there, and why it was refused.
  await httpPost(page, `${route}/messages`, { content: REFUSED });
  await expect.poll(isIdle, slow).toBe(true);
  const refusals = async () =>
    (await stored('tips')).filter(({ content }) => content.code === 'USER_AGENT_SESSION_LOCKED').length;
  await expect.poll(refusals, { ...slow, message: 'The Host must refuse the message because of the lock' }).toBe(1);
  passed('host_refuses_a_message_that_still_arrives');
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
  await clientTurnIsShownOnce();
  await send('SESSION_STUDIO_NEXT');
  const [first, second] = Object.entries(REPLIES);
  assert.deepEqual(markers(requestFor('SESSION_STUDIO_NEXT').history), [...first, ...second]);
  passed('next_turn_builds_on_the_client_turn');
  // The next turn reads the history again, so look for a second copy once more.
  const texts = (await stored('text')).map(({ content }) => content.content);
  assert.deepEqual(markers(texts), Object.entries(REPLIES).flat());
  await clientTurnIsShownOnce();
  passed('client_turn_is_shown_once');

  const session = client.readSession(file);
  assert.deepEqual(markers(session.prompts), Object.keys(REPLIES));
  assert.equal(session.oneLine, true, 'The session file has a second branch, so a turn is lost');
  assert.equal(requestFor(REFUSED), undefined);
  passed('session_file_holds_every_turn_once_in_one_line');
}

try {
  const launched = await launchWithIdentity(
    (remaining) =>
      launchIsolatedElectron(
        electron,
        {
          executablePath,
          args: [],
          cwd: sandbox,
          env: {
            ...env,
            AIONUI_E2E_TEST: '1',
            AIONUI_DISABLE_DEVTOOLS: '1',
            AIONUI_CDP_PORT: '0',
            AIONUI_EXTENSIONS_PATH: folder('extensions'),
            AIONUI_EXTENSION_STATES_FILE: path.join(sandbox, 'extension-states.json'),
          },
          timeout: Math.min(remaining, 60_000),
        },
        sandbox
      ),
    // Intel Mac runners need longer for the first window.
    { launchNumber: 1, record() {}, launchTimeoutMs: target === 'darwin-x64' ? 120_000 : 90_000 }
  );
  app = launched.app;
  verifyInstalledBackend(launched.identity);
  page = await app.firstWindow();
  // acceptance.py stops only this process and not the app. So the check has its own, shorter limits.
  await boundedWait(shareOneSession, 'session-holder', { timeoutMs: 300_000 });
  report.status = 'passed';
  enter('done');
} catch (error) {
  fail(error);
  const picture = { path: path.join(output, 'session-holder-failure.png'), timeout: 30_000 };
  await page?.screenshot(picture).catch(() => {});
} finally {
  closing = true;
  const main = app?.process();
  // This also fails when a local run changed the real home.
  await boundedWait(() => closeElectron(app), 'session-holder-close', { timeoutMs: 40_000 }).catch(fail);
  main?.kill('SIGKILL');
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
