import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REPLIES,
  expectedHolder,
  findSession,
  readSession,
  startModel,
} from '../../../scripts/studio-preview/host-release/probes/terminalClient.mjs';

describe('terminal client beside Studio', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-terminal-client-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('expects the client by name only where native can prove it', () => {
    const named = [
      ['darwin', 'arm64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
    ] as const;
    for (const [platform, arch] of named) expect(expectedHolder(platform, arch)).toBe('cli');
    expect(expectedHolder('darwin', 'x64')).toBe('native');
    expect(expectedHolder('win32', 'x64')).toBe('native');
  });

  it("keeps the client's turn open until the check answers it, and nobody else's", async () => {
    const model = await startModel();
    const ask = async (prompt: string) => {
      const messages = [
        { role: 'system', content: 'rules' },
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ];
      const response = await fetch(`${model.baseUrl}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ messages }),
      });
      return response.text();
    };
    try {
      let answered = false;
      const turn = ask('SESSION_TERMINAL_TURN').then((text) => {
        answered = true;
        return text;
      });
      expect(await ask('SESSION_STUDIO_FIRST')).toContain(REPLIES.SESSION_STUDIO_FIRST);
      expect(answered).toBe(false);
      model.answerClient();
      expect(await turn).toContain(REPLIES.SESSION_TERMINAL_TURN);
      expect(model.requests.map(({ prompt }) => prompt).toSorted()).toEqual([
        'SESSION_STUDIO_FIRST',
        'SESSION_TERMINAL_TURN',
      ]);
    } finally {
      await model.close();
    }
  });

  it('reads the prompts of a session file and notices a second branch', () => {
    const folder = path.join(home, '.aelix', 'sessions', 'workspace');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'one.jsonl');
    const message = (id: string, parentId: string | null, role: string, text: string) =>
      JSON.stringify({ type: 'message', id, parentId, message: { role, content: [{ type: 'text', text }] } });
    const lines = [
      JSON.stringify({ type: 'session', id: 's' }),
      message('a', null, 'user', 'first'),
      message('b', 'a', 'assistant', 'reply'),
      message('c', 'b', 'user', 'second'),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    expect(findSession(home)).toBe(file);
    expect(readSession(file)).toEqual({ prompts: ['first', 'second'], oneLine: true });

    // What a second writer does: it continues from an entry that is no longer the last one.
    fs.appendFileSync(file, message('d', 'b', 'user', 'third') + '\n');
    expect(readSession(file)).toEqual({ prompts: ['first', 'second', 'third'], oneLine: false });

    fs.writeFileSync(path.join(folder, 'two.jsonl'), '');
    expect(() => findSession(home)).toThrow('found 2');
  });
});
