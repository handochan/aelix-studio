/** The public terminal client beside Studio: a scripted model, one turn of the client, and the session file they share. */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

/** The prompts of the check, each with the only answer that the scripted model gives. */
export const REPLIES = {
  SESSION_STUDIO_FIRST: 'STUDIO_FIRST_REPLY',
  SESSION_TERMINAL_TURN: 'TERMINAL_TURN_REPLY',
  SESSION_STUDIO_NEXT: 'STUDIO_NEXT_REPLY',
};
/** Studio must not deliver this prompt, neither while the client has the session nor afterwards. */
export const REFUSED = 'SESSION_REFUSED_WHILE_HELD';

/** Native v0.1.1 can prove that the client is the holder, except on Intel Macs and Windows (aelix-ai #930). */
export function expectedHolder(platform = process.platform, arch = process.arch) {
  return platform === 'win32' || (platform === 'darwin' && arch === 'x64') ? 'native' : 'cli';
}

const textOf = ({ content }) =>
  typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');

/**
 * Start a loopback model. It leaves the client's turn unanswered until `answerClient()`, and the client keeps the
 * session for that long. `requests` holds what each program sent, in order.
 */
export async function startModel() {
  const requests = [];
  let answerClient;
  const mayAnswerClient = new Promise((resolve) => (answerClient = resolve));
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const texts = JSON.parse(body)
      .messages.filter(({ role }) => role !== 'system')
      .map(textOf);
    const prompt = [...Object.keys(REPLIES), REFUSED].find((name) => texts.at(-1)?.includes(name));
    requests.push({ prompt, history: texts.slice(0, -1) });
    const event = (delta, finish_reason = null) =>
      `data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'one',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(event({ role: 'assistant', content: '' }));
    if (prompt === 'SESSION_TERMINAL_TURN') await mayAnswerClient;
    response.end(event({ content: REPLIES[prompt] ?? 'UNEXPECTED_PROMPT' }) + event({}, 'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    answerClient,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

/** Register the scripted model as the only provider of an Aelix directory. */
export function writeAgentFiles(agent, baseUrl) {
  const model = { id: 'one', name: 'one', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 1024 };
  const fixture = { baseUrl, api: 'openai-completions', apiKey: 'synthetic-fixture-key', models: [model] };
  fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { fixture } }));
  fs.writeFileSync(
    path.join(agent, 'settings.json'),
    JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one' })
  );
}

/**
 * Start one turn of the unmodified public client on a session file, as `aelix --session <file> -p <prompt>`.
 * `done` resolves to the exit code and everything the client printed.
 */
export function startClientTurn({ python, file, workspace, env }) {
  const entry = 'from aelix_coding_agent.cli.entry import main_sync; raise SystemExit(main_sync())';
  const args = [
    '--offline',
    '--provider',
    'fixture',
    '--model',
    'one',
    '--session',
    file,
    '-p',
    'SESSION_TERMINAL_TURN',
  ];
  const child = spawn(python, ['-B', '-X', 'utf8', '-c', entry, ...args], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
  const done = once(child, 'close').then(([code]) => ({ code, output }));
  return { child, done };
}

/** Ask native itself who holds the session, without Studio (see lockProof.py). */
export async function askNative({ python, file, env }) {
  const script = path.join(import.meta.dirname, 'lockProof.py');
  const options = { env, timeout: 30_000, windowsHide: true };
  const { stdout } = await promisify(execFile)(python, ['-B', '-X', 'utf8', script, file], options);
  return JSON.parse(stdout);
}

/**
 * Whether Studio must name the client, from the answer of native. Native does not name a holder if somebody else can
 * write to a folder that it depends on, and then the general text is right. No other reason is good enough.
 */
export function mustNameClient({ holder, reason, refusedFolders }) {
  if (holder === 'cli') return true;
  if (refusedFolders.length > 0) return false;
  throw new Error(`The client did not prove itself to native: ${reason ?? holder}`);
}

/** Find the one native session below a home directory. Studio's agent and the client both keep sessions there. */
export function findSession(home) {
  const root = path.join(home, '.aelix', 'sessions');
  const files = fs
    .readdirSync(root, { recursive: true })
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(root, name));
  if (files.length !== 1) throw new Error(`Expected one native session file, found ${files.length}`);
  return files[0];
}

/** Read the prompts of a session file, and whether its entries form one line. A lost turn shows up as a second branch. */
export function readSession(file) {
  const entries = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const parents = entries.map(({ parentId }) => parentId).filter(Boolean);
  return {
    prompts: entries
      .filter(({ type, message }) => type === 'message' && message.role === 'user')
      .map((entry) => textOf(entry.message)),
    oneLine: new Set(parents).size === parents.length,
  };
}
