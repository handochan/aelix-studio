/**
 * Two real Studio windows against the real Host, ACP and worker, with a scripted local model.
 * Run with Bun from the repository root (see README):
 *   bun tests/fixtures/studio-93-s3/realHost.ts HOST_BINARY ACP_SRC PYTHON AELIX
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { guardStudioHome, isolatedEnvironment } from '../../../scripts/local-run/isolation.mjs';
import type { ChildQuestion, ChildRecordsDriver, ChildRecordsState } from '@/renderer/services/runtime/ChildRecords';
import type { WindowCommand, WindowEvent } from './realHostWindow';

const [hostBinary, acpSource, python, aelix] = process.argv.slice(2).map((path) => resolve(path));
assert.ok(aelix, 'Usage: bun realHost.ts HOST_BINARY ACP_SRC PYTHON AELIX');
const root = await realpath(await mkdtemp('/tmp/studio-s3-'));
const [workspace, agent, data, tmp] = ['work', 'agent', 'data', 'tmp'].map((name) => join(root, name));
const verifyHome = guardStudioHome({ roots: [root] });
/** The Host and all it starts see only this HOME. */
const isolated = isolatedEnvironment(root, { PATH: process.env.PATH ?? '', TMPDIR: tmp, TMP: tmp, TEMP: tmp });
const auth = randomBytes(32).toString('hex');
/** Private text that no log may hold. */
const STEER = 'PRIVATE_STEER_LINE';
const CONTENT = 'PRIVATE_FILE_CONTENT';
/** `/hold` runs until its file appears. ACP takes no write for a child meanwhile, because a command may reload. */
const HOLD = `import asyncio
from pathlib import Path
def setup(api):
    async def hold(args, ctx):
        Path(ctx.cwd, "hold.started").touch()
        while not Path(ctx.cwd, "hold.done").exists():
            await asyncio.sleep(0.02)
    api.register_command("hold", description="Wait", handler=hold)
`;

const say = (line: string): void => console.log('S3 ' + line);
async function until<T>(read: () => T | Promise<T>, what: string, seconds = 90): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(25)) {
    const found = await read();
    if (found) {
      say('ok: ' + what);
      return found;
    }
  }
  throw new Error('Not seen: ' + what);
}

// === the scripted model ===

type ChatMessage = { role: string; content?: unknown };
type ChatRequest = { messages: ChatMessage[]; tools?: { function?: { name?: string } }[] };
const textOf = ({ content }: ChatMessage): string => (typeof content === 'string' ? content : JSON.stringify(content));
const tasks: string[] = [];
const agentCalls: string[] = [];
const childRequests: string[] = [];
let noticeTurns = 0;
let calls = 0;
let releaseHeld: () => void = () => {};
const held = new Promise<void>((done) => (releaseHeld = done));

const call = (name: string, args: object, id: string): object => ({
  role: 'assistant',
  tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
function parentTurn({ messages }: ChatRequest): object {
  const asked = messages.findLastIndex(({ role }) => role === 'user');
  if (textOf(messages[asked]).includes('CHILD_DONE')) {
    noticeTurns += 1;
    return { role: 'assistant', content: 'NOTICE_READ' };
  }
  const done = messages.slice(asked).filter(({ role }) => role === 'tool').length;
  if (!textOf(messages[asked]).includes('SPAWN') || done >= tasks.length) return { role: 'assistant', content: 'OK' };
  // Longer than native keeps, as some providers' IDs are.
  const id = `call_${(calls += 1)}_` + 'Provider/Id+'.repeat(30);
  agentCalls.push(id);
  return call('agent', { profile: 'worker', action: 'spawn', task: tasks[done] }, id);
}
async function childTurn({ messages }: ChatRequest): Promise<object> {
  childRequests.push(JSON.stringify(messages));
  const task = textOf(messages.find(({ role }) => role === 'user')!);
  const file = /CHILD_WRITE (\S+)/.exec(task)?.[1].replace(/\W+$/, '');
  if (messages.at(-1)!.role === 'tool') return { role: 'assistant', content: 'CHILD_DONE wrote' };
  if (file) return call('write', { path: file, content: CONTENT }, `call_write_${(calls += 1)}`);
  if (!messages.some(({ role }) => role === 'assistant')) await held;
  return { role: 'assistant', content: 'CHILD_DONE' };
}
const model = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const chat = (await request.json()) as ChatRequest;
    const parent = chat.tools?.some((tool) => tool.function?.name === 'agent');
    const delta = parent ? parentTurn(chat) : await childTurn(chat);
    const frame = (part: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'one', choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
    const body = frame(delta, null) + frame({}, 'tool_calls' in delta ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  },
});

// === the Host ===

const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
const base = `http://127.0.0.1:${probe.port}`;
await probe.stop(true);
let host: ReturnType<typeof Bun.spawn> | undefined;

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-aionui-studio-auth': auth, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const envelope = (await response.json()) as { success: boolean; data: T };
  assert.ok(response.ok && envelope.success, `${path}: ${response.status}`);
  return envelope.data;
}

async function startHost(): Promise<void> {
  await Promise.all([workspace, join(agent, 'agents'), tmp].map((path) => mkdir(path, { recursive: true })));
  const provider = {
    baseUrl: `http://127.0.0.1:${model.port}/v1`,
    api: 'openai-completions',
    apiKey: 'synthetic-fixture-key',
    models: [{ id: 'one', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 2048 }],
  };
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: provider } }));
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one' }));
  const profile = '---\nname: worker\ndescription: Work\ntools: [read, write]\n---\nDo the task.\n';
  await writeFile(join(agent, 'agents/worker.md'), profile);
  await writeFile(join(root, 'hold.py'), HOLD);
  // The Host takes only the launch a prepared Studio runtime has, so the launcher finds the packages itself.
  const flags = [
    '--aelix',
    aelix,
    '--state-dir',
    join(root, 'state'),
    '--enable-agents',
    '--permission-mode',
    'default',
    '--extension',
    join(root, 'hold.py'),
  ];
  const site = Bun.spawnSync([python, '-I', '-c', 'import site; print(site.getsitepackages()[0])']).stdout.toString();
  const launcher = join(root, 'launch.py');
  await writeFile(
    launcher,
    `import os, sys
sys.path[:0] = ${JSON.stringify([acpSource, site.trim()])}
os.environ["AELIX_SETTINGS_PATH"] = ${JSON.stringify(join(agent, 'settings.json'))}
sys.argv = ["aelix-acp", *${JSON.stringify(flags)}]
from aelix_acp.server import main
main()
`
  );
  const launch = {
    command: python,
    args: ['-I', '-S', '-B', '-X', 'utf8', launcher, 'acp', '--profile', 'coding'],
    env: { AELIX_CODING_AGENT_DIR: agent, AELIX_ACP_STUDIO_MANAGED: '1' },
  };
  const log = await open(join(root, 'host.log'), 'a');
  host = Bun.spawn(
    [
      hostBinary,
      '--local',
      '--studio-auth',
      '--host',
      '127.0.0.1',
      '--port',
      new URL(base).port,
      '--data-dir',
      data,
      '--work-dir',
      workspace,
    ],
    {
      cwd: root,
      stdin: Buffer.from(auth),
      stdout: log.fd,
      stderr: log.fd,
      env: {
        ...isolated,
        AIONUI_DISABLE_AUTO_UPDATE: '1',
        AIONUI_STUDIO_AELIX_LAUNCH: JSON.stringify(launch),
      },
    }
  );
  await log.close();
  await until(
    () =>
      fetch(base + '/health').then(
        (reply) => reply.ok,
        () => false
      ),
    'the Host is up'
  );
}

// === the windows ===

class StudioWindow {
  readonly states: ChildRecordsState[] = [];
  readonly sent: Extract<WindowEvent, { type: 'sent' }>[] = [];
  readonly logs: string[] = [];
  readonly #worker = new Worker(new URL('./realHostWindow.ts', import.meta.url).href);

  constructor(conversationId: string) {
    this.#worker.onmessage = ({ data: event }: { data: WindowEvent }) => {
      if (event.type === 'state') this.states.push(event.state);
      else if (event.type === 'sent') this.sent.push(event);
      else this.logs.push(event.line);
    };
    this.post({ type: 'start', base, auth, conversationId });
  }

  post(command: WindowCommand): void {
    this.#worker.postMessage(command);
  }
  call(method: Exclude<keyof ChildRecordsDriver, 'getState'>, ...args: unknown[]): void {
    this.post({ type: 'call', method, args });
  }
  close(): void {
    this.#worker.terminate();
  }
  get state(): ChildRecordsState {
    return this.states.at(-1)!;
  }
  question(id: string): ChildQuestion {
    return this.state.questions.find((question) => question.id === id)!;
  }
  /** Relay writes of `method`, or answers to one question. */
  writes(method: string): Record<string, unknown>[] {
    return this.sent.filter(({ body }) => String(body.method).endsWith('/' + method)).map(({ body }) => body);
  }
  answers(id: string): number {
    return this.sent.filter(({ path, body }) => path.endsWith('/confirm') && body.msg_id === id).length;
  }
}

const windows: StudioWindow[] = [];
const every = (check: (state: ChildRecordsState, window: StudioWindow) => unknown) => (): boolean =>
  windows.every((window) => window.states.length > 0 && check(window.state, window));

try {
  await startHost();
  const { id } = await api<{ id: string }>('/api/conversations', {
    type: 'acp',
    name: 'S3',
    extra: { agent_id: 'builtin-aelix', backend: 'aelix', workspace, custom_workspace: true },
  });
  const scope = '/api/conversations/' + id;
  const idle = async () => (await api<{ runtime?: { state: string } }>(scope)).runtime?.state === 'idle';

  // A chat opens before its runtime is up.
  windows.push(new StudioWindow(id), new StudioWindow(id));
  const [first, second] = windows;
  await until(
    every(({ phase }) => phase === 'unsupported'),
    'no children before the runtime is up'
  );
  await api(scope + '/runtime/ensure', {});
  for (const window of windows) window.call('runtimeReady');
  const offered = ({ phase, methods }: ChildRecordsState) =>
    phase === 'ready' && methods.steer && methods.stop && methods.notices && methods.lookup;
  await until(every(offered), 'both windows subscribed, with every operation offered');

  /** Run a parent turn that starts one background child per task, and allow the parent's own calls. */
  async function spawn(...next: string[]): Promise<void> {
    tasks.splice(0, tasks.length, ...next);
    const before = agentCalls.length;
    await api(scope + '/messages', { content: 'SPAWN' });
    await until(async () => {
      for (const { id: asked, child, status, confirmed } of first.state.questions) {
        if (!child && status === 'open' && confirmed) first.call('answer', asked, 'allow-once');
      }
      return agentCalls.length === before + next.length && (await idle());
    }, `the parent started ${next.length} children`);
  }
  const taskOf = (childId: string) => {
    const { cardId } = first.state.children[childId];
    return agentCalls.indexOf(cardId);
  };

  await spawn('CHILD_HOLD steered', 'CHILD_WRITE child.txt', 'CHILD_HOLD stopped');
  await until(
    every(({ children }) => Object.keys(children).length === 3),
    'three children in both windows'
  );
  const { epoch } = first.state;
  const byTask = Object.keys(first.state.children).toSorted((left, right) => taskOf(left) - taskOf(right));
  const [steered, writer, stopped] = byTask;
  assert.deepEqual(byTask.map(taskOf), [0, 1, 2], 'A child is not on the card of the call that started it');
  assert.ok(agentCalls[0].length > 256);
  const history = JSON.stringify(await api(scope + '/messages'));
  assert.ok(
    agentCalls.every((card) => history.includes(card)),
    'A stored card has another ID'
  );
  say('ok: each child is on the card of its own call, by a long provider ID');

  // === approval, with a lost socket and a lost reply ===
  const asked = await until(
    () =>
      first.state.questions.find(
        ({ child, status, confirmed }) => child?.id === writer && status === 'open' && confirmed
      ),
    'the child asks while the parent is idle'
  );
  await until(
    every((_state, window) => window.question(asked.id)?.confirmed),
    'the same question in both windows'
  );
  assert.equal(asked.parentCardId, first.state.children[writer].cardId);
  assert.deepEqual(asked.paths, [join(await realpath(workspace), 'child.txt')]);
  assert.deepEqual(
    asked.options.map(({ kind }) => kind),
    ['allow_once', 'allow_always', 'reject_once']
  );
  const reconnecting = second.states.length;
  second.post({ type: 'closeSocket' });
  await until(
    () =>
      second.states.slice(reconnecting).some((state) => state.questions.some((q) => q.id === asked.id && !q.confirmed)),
    'the second window stops offering answers after its socket is lost'
  );
  await until(() => second.question(asked.id).confirmed, 'and offers them again once the Host lists the question');

  first.post({ type: 'loseReply', match: '/confirm' });
  first.call('answer', asked.id, 'allow-once');
  await until(
    every((_state, window) => window.question(asked.id).result === 'allowed'),
    'both windows show "allowed"'
  );
  assert.equal(await readFile(join(workspace, 'child.txt'), 'utf8'), CONTENT);
  second.call('answer', asked.id, 'reject-once');
  await Bun.sleep(300);
  assert.deepEqual([first.answers(asked.id), second.answers(asked.id)], [1, 0]);
  say('ok: one answer was sent although its reply was lost');

  // === a refusal while a command runs ===
  await until(
    every(({ children }) => children[steered].state === 'running' && children[stopped].state === 'running'),
    'the held children run'
  );
  await api(scope + '/messages', { content: '/hold' });
  await until(() => existsSync(join(workspace, 'hold.started')), 'a command runs in the parent');
  first.call('stop', epoch, stopped);
  await until(
    () => first.state.receipts.some(({ kind, reason }) => kind === 'stop' && reason === 'changing'),
    'a stop is refused for that reason'
  );
  await until(() => first.state.phase === 'ready', 'and the window stays connected');
  assert.equal(first.state.children[stopped].end, null);
  const lists = first.writes('list').length;
  await writeFile(join(workspace, 'hold.done'), '');
  await until(idle, 'the command is over');
  // The idle parent does not prove that ACP takes writes again. The list it asks for after a command does.
  await until(
    () => first.writes('list').length > lists && first.state.phase === 'ready',
    'and the children are listed again'
  );

  // === steer with a lost reply, and stop from the other window ===
  first.post({ type: 'loseReply', match: '/children/steer' });
  first.call('steer', epoch, steered, STEER);
  const receipt = await until(
    () => first.state.receipts.find(({ status }) => status === 'unknown'),
    'an uncertain steer'
  );
  first.call('lookUp', receipt.requestId);
  await until(
    () =>
      first.state.receipts.some(({ requestId, status }) => requestId === receipt.requestId && status === 'accepted'),
    'its lookup says that it was queued'
  );
  second.call('stop', epoch, stopped);
  await until(
    every(({ children }) => children[stopped].end === 'stopped'),
    'the stopped child ended in both windows'
  );
  assert.equal(first.state.children[steered].end, null);
  releaseHeld();
  await until(
    every(({ children }) => children[steered].end === 'completed'),
    'the steered child completed'
  );
  assert.equal(first.writes('steer').length, 1);
  const read = childRequests.filter((request) => request.includes(STEER));
  assert.ok(read.length > 0 && read.every((request) => request.includes('CHILD_HOLD steered')));
  assert.ok(
    read.every((request) => request.split(STEER).length === 2),
    'The child got the line twice'
  );
  say('ok: the steered child alone got the line, once');

  // === records ===
  first.call('expand', epoch, writer, true);
  await until(
    () => first.state.children[writer].events.some(({ kind }) => kind === 'text'),
    'the records of the writing child'
  );
  const kinds = first.state.children[writer].events.map(({ kind }) => kind);
  assert.ok(
    ['state', 'toolStart', 'approval', 'toolEnd', 'text'].every((kind) => kinds.includes(kind as never)),
    String(kinds)
  );
  assert.deepEqual(
    windows.map(({ state }) => state.conflicts),
    [0, 0]
  );

  // === one wake for two windows ===
  await until(
    every(({ wake }) => wake !== null),
    'both windows know the waiting results'
  );
  assert.equal(noticeTurns, 0);
  await until(idle, 'the parent is idle');
  for (const window of windows) window.call('observeParent', true);
  await until(
    every(
      ({ wake, usedWakes, receipts }) =>
        wake === null && usedWakes.length > 0 && receipts.every(({ kind }) => kind !== 'wake')
    ),
    'the results were added'
  );
  const used = new Set(windows.flatMap(({ state }) => state.usedWakes));
  const turns = new Set(windows.flatMap(({ states }) => states.map(({ noticeTurn }) => noticeTurn).filter(Boolean)));
  say(`model calls for notices: ${noticeTurns}, notice turns: ${JSON.stringify([...turns])}`);
  assert.ok(turns.size <= used.size, 'A key bought more than one turn');
  assert.ok(
    windows.some(({ states }) => states.some(({ noticeTurn }) => noticeTurn !== null)),
    'No output named the turn'
  );
  say(`ok: ${used.size} wake key(s), as many notice turns, two windows`);
  for (const window of windows) window.call('observeParent', false);

  // === another worker ===
  await spawn('CHILD_WRITE late.txt');
  const old = await until(
    () => first.state.questions.find(({ child, status, confirmed }) => child && status === 'open' && confirmed),
    'another child asks'
  );
  await until(() => second.question(old.id)?.confirmed, 'in both windows');
  const { bindingId, epoch: oldEpoch } = first.state;
  const follows = ({ state }: StudioWindow) => state.bindingId !== bindingId && offered(state);
  await api(scope + '/runtime/restart', {});
  // No frame says that the worker was replaced. The window that did it knows; the other one sees the next output.
  first.call('runtimeReady');
  await until(() => follows(first), 'the window that restarted the runtime follows the new worker');
  await api(scope + '/messages', { content: 'AFTER_THE_RESTART' });
  await until(() => follows(second), 'the other window follows at its first output');
  await until(
    every((_state, window) => window.question(old.id).status === 'settled'),
    'the old question is over in both'
  );
  await until(idle, 'the parent is idle again');
  const sent = windows.map((window) => window.sent.length);
  for (const window of windows) {
    window.call('answer', old.id, 'allow-once');
    window.call('stop', oldEpoch, old.child!.id);
    window.call('steer', oldEpoch, old.child!.id, STEER);
  }
  await Bun.sleep(500);
  assert.deepEqual(
    windows.map((window) => window.sent.length),
    sent,
    'Something was sent to the replaced worker'
  );
  assert.ok(!existsSync(join(workspace, 'late.txt')));
  say('ok: nothing was answered or sent for the replaced worker');

  // === no private text in a log ===
  assert.ok(first.logs.length > 0);
  const kept = await readdir(join(data, 'logs'), { recursive: true, withFileTypes: true });
  const files = kept.filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name));
  assert.ok(files.length > 0, 'The Host kept no log file');
  const hostLogs = await Promise.all([join(root, 'host.log'), ...files].map((file) => readFile(file, 'utf8')));
  const logs = [...hostLogs, ...windows.flatMap((window) => window.logs)].join('\n');
  for (const secret of [STEER, CONTENT, 'child.txt', 'late.txt'])
    assert.ok(!logs.includes(secret), 'Private text in a log');
  say('ok: no line, file content or file name in the Host or window logs');
  say('PASSED');
} catch (error) {
  for (const [index, window] of windows.entries()) {
    const { phase, bindingId, epoch, methods, receipts, wake, usedWakes } = window.state ?? {};
    console.error('window', index + 1, JSON.stringify({ phase, bindingId, epoch, methods, receipts, wake, usedWakes }));
  }
  throw error;
} finally {
  releaseHeld();
  for (const window of windows) window.close();
  host?.kill();
  await host?.exited;
  await model.stop(true);
  try {
    verifyHome();
  } finally {
    if (process.env.KEEP_S3_ROOT) say('kept ' + root);
    else await rm(root, { recursive: true, force: true });
  }
}
process.exit(0);
