import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  guardStudioHome,
  isolatedEnvironment,
  makeScratchRoot,
  scratchOverride,
} from '../../../scripts/local-run/isolation.mjs';

const roots: string[] = [];
const scratch = () => {
  const root = fs.realpathSync(makeScratchRoot());
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('replaces inherited home and profile paths and creates writable scratch paths', () => {
  const root = scratch();
  const env = isolatedEnvironment(root, { home: '/operator', AIONUI_E2E_USER_DATA_DIR: '/operator', DISPLAY: ':5' });
  expect([env.HOME, env.USERPROFILE, env.CFFIXED_USER_HOME]).toEqual(Array(3).fill(path.join(root, 'home')));
  const dirs = [env.AIONUI_E2E_USER_DATA_DIR, env.AIONUI_DATA_DIR, env.AIONUI_LOG_DIR, env.PYTHONPYCACHEPREFIX];
  expect(dirs.every((dir) => dir.startsWith(root + path.sep) && fs.statSync(dir).isDirectory())).toBe(true);
  expect(env).toMatchObject({ DISPLAY: ':5' });
  expect(env).not.toHaveProperty('home');
});

it('rejects the real account home and paths outside the scratch root', () => {
  expect(() => isolatedEnvironment(os.userInfo().homedir)).toThrow(/scratch root/);
  expect(() => isolatedEnvironment(scratch(), {}, { profile: '../escape' })).toThrow(/escapes scratch/);
  expect(() => scratchOverride(os.userInfo().homedir)).toThrow(/temporary directory/);
});

it('refuses to create directories through a redirected scratch home', () => {
  const root = scratch();
  const destination = scratch();
  fs.symlinkSync(destination, path.join(root, 'home'), 'junction');
  expect(() => isolatedEnvironment(root)).toThrow();
  expect(fs.readdirSync(destination)).toEqual([]);
});

it('detects retargeted aliases in the final guard', () => {
  const root = scratch();
  const alias = path.join(root, '.aelix-studio');
  fs.symlinkSync(scratch(), alias, 'junction');
  const check = guardStudioHome({ home: root, ci: '' });
  fs.unlinkSync(alias);
  fs.symlinkSync(scratch(), alias, 'junction');
  expect(check).toThrow(/changed real-home state.*\.aelix-studio/);
});

it('detects writes to existing log files without a directory listing change', () => {
  const root = scratch();
  const logs = path.join(root, 'Library', 'Logs', 'Aelix Studio-Dev', '2026', '12', '14');
  fs.mkdirSync(logs, { recursive: true });
  const log = path.join(logs, 'aioncore.log');
  fs.writeFileSync(log, 'existing');
  const check = guardStudioHome({ home: root, ci: '' });
  check();
  fs.appendFileSync(log, 'new activity');
  expect(check).toThrow(/aioncore\.log/);
});

it('skips the real-home audit on throwaway CI runners', () => {
  const root = scratch();
  const check = guardStudioHome({ home: root, ci: 'true' });
  fs.writeFileSync(path.join(root, '.aelix-studio'), 'fixture');
  expect(check).not.toThrow();
});
