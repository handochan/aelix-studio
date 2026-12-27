/** The environment of terminal CLI runs (Studio #165): lists that installers split stay whole. */
import { describe, expect, it } from 'vitest';
import { listSafeFileUrl, terminalEnvironment } from './environment';
import type { TerminalTarget } from './target';

const target = (extra: Partial<TerminalTarget> = {}): TerminalTarget => ({
  id: 'a'.repeat(32),
  root: '/envs/aelix',
  bin: '/envs/aelix/bin',
  cli: '/envs/aelix/bin/aelix',
  interpreter: '/envs/aelix/bin/python',
  entry: { module: 'aelix_coding_agent.cli.entry', attribute: 'main_sync' },
  site: '/envs/aelix/lib/python3.12/site-packages',
  agentDirectory: '/home/u/.aelix/agent',
  hasPip: false,
  uv: '/opt/uv/bin/uv',
  extensions: [],
  complete: true,
  identity: '1:2',
  fingerprint: '',
  ...extra,
});

describe.skipIf(process.platform === 'win32')('terminal CLI environment', () => {
  it('gives uv and pip one wheel location even when its path has commas and spaces', () => {
    const links = '/state/Application Support/terminal-imports/a,b';
    const env = terminalEnvironment({ PATH: '/usr/bin' }, 'darwin', target(), { work: '/tmp/w', offlineLinks: links });
    expect(env.UV_FIND_LINKS).toBe('file:///state/Application%20Support/terminal-imports/a%2Cb');
    expect(env.UV_FIND_LINKS?.split(',')).toHaveLength(1);
    expect(env.PIP_FIND_LINKS?.split(/\s+/)).toHaveLength(1);
    expect(decodeURIComponent(new URL(env.UV_FIND_LINKS ?? '').pathname)).toBe(links);
    expect(listSafeFileUrl('/a,b c')).toBe('file:///a%2Cb%20c');
  });

  it('gives uv a constraints file whose path has spaces as one URL', () => {
    const env = terminalEnvironment({ PATH: '/usr/bin' }, 'darwin', target(), {
      work: '/Users/a b/T',
      constraints: '/Users/a b/T/cli-constraints.txt',
    });
    expect(env.UV_CONSTRAINT).toBe('file:///Users/a%20b/T/cli-constraints.txt');
    expect(env.UV_CONSTRAINT?.split(' ')).toHaveLength(1);
  });

  it('holds the CLI with constraints for pip and uv, and never the bundle binding', () => {
    const env = terminalEnvironment({ PATH: '/usr/bin' }, 'darwin', target(), {
      work: '/tmp/w',
      constraints: '/tmp/w/cli-constraints.txt',
    });
    expect(env.PIP_CONSTRAINT).toBe('file:///tmp/w/cli-constraints.txt');
    expect(env.UV_CONSTRAINT).toBe('file:///tmp/w/cli-constraints.txt');
    expect(env.PYTHONPATH).toBeUndefined();
    expect(env.AELIX_CODING_AGENT_DIR).toBe('/home/u/.aelix/agent');
    expect(env.PATH.split(':')[0]).toBe('/opt/uv/bin');
  });
});
