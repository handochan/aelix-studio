import { createHash } from 'node:crypto';
/**
 * Online installs through the helper service with the user's extension settings (Studio #32
 * 1b): the stored settings, the proxy, private Git and git subdirectories. The bundled runtime
 * is the fake one; Studio's own Git steps run the real `git` against local repositories.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFakeBundle,
  fakeRuntime,
  installWheel,
  scriptedSpawn,
  type FakeRuntimeOptions,
} from '../../../../tests/fixtures/extensionRuntime';
import { writeWheel } from '../../../../tests/fixtures/extensionWheels';
import { ExtensionService, type ExtensionServiceOptions } from '../../host/service';
import { generationPaths, locateLayout } from '../../store/layout';
import { readPointer } from '../../store/pointer';
import type { ExtensionListing, ExtensionOperation, ExtensionReply, ExtensionSettingsState } from '../../types';

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawnChild } from '../../process';
import * as checkout from './checkout';
import { gitCredentialEntries } from './credentials';
import { readResolutionReport } from './indexPip';

const run = promisify(execFile);
const OWNER = 'window:1';
const PROXY = 'http://proxy.corp.example:3128';

// POSIX paths and the real `git`; git installs are not offered on Windows.
describe.skipIf(process.platform === 'win32')('online installs with the extension settings', () => {
  let scratch = '';
  let root = '';
  let runtime: FakeRuntimeOptions;
  let spawn: ReturnType<typeof fakeRuntime>;
  let service: ExtensionService;
  const start = (options: Partial<ExtensionServiceOptions> = {}): ExtensionService =>
    new ExtensionService({ runtime: runtime.bundle, root, spawn, env: { PATH: '/usr/bin' }, ...options });
  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-online-')));
    root = path.join(scratch, 'user data', 'aelix-runtime');
    runtime = { bundle: await createFakeBundle(path.join(scratch, 'bundle')) };
    spawn = fakeRuntime(runtime);
    service = start();
  });
  afterEach(async () => {
    await service.dispose();
    await rm(scratch, { recursive: true, force: true });
  });

  const data = <T>(reply: ExtensionReply): T => {
    if (reply.ok === false) throw new Error(`request failed: ${reply.code} ${(reply.detail ?? []).join('; ')}`);
    return reply.data as T;
  };
  const settings = async (target = service): Promise<ExtensionSettingsState> =>
    data<ExtensionSettingsState>(await target.request(OWNER, { action: 'get_settings' }));
  const save = (change: unknown, target = service): Promise<ExtensionReply> =>
    target.request(OWNER, { action: 'set_settings', settings: change });
  const settle = async (reply: ExtensionReply, polls = 1000): Promise<ExtensionOperation> => {
    let state = data<ExtensionOperation>(reply);
    for (
      let round = 0;
      round < polls && !['switched', 'already_latest', 'failed', 'cancelled'].includes(state.phase);
      round += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = data<ExtensionOperation>(
        await service.request(OWNER, { action: 'poll', operationId: state.operationId })
      );
    }
    return state;
  };
  const listing = async (): Promise<ExtensionListing> =>
    data<ExtensionListing>(await service.request(OWNER, { action: 'list' }));
  const installer = () => spawn.calls.find((call) => call.args.includes('install') && call.args.includes('native'));
  /** An index install whose installer puts a fixture wheel in place. */
  const installFromIndex = async (): Promise<ExtensionOperation> => {
    const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-one', version: '1.0.0' });
    runtime.install = async (venv) => {
      await installWheel(venv, wheel);
      return 0;
    };
    return settle(await service.request(OWNER, { action: 'install', source: { kind: 'index', name: 'demo-one' } }));
  };

  describe('settings', () => {
    it('are the defaults until saved, and reading them creates nothing', async () => {
      expect(await settings()).toEqual({
        settings: { onlineInstall: true, proxy: null, privateGit: false, proxyAuthentication: false },
        unreadable: false,
        onlineInstallLocked: false,
        credentialMode: 'memory-only',
        hasSavedCredentials: false,
      });
      expect(await readdir(scratch)).not.toContain('user data');
      expect(spawn.calls).toEqual([]);
    });

    it('are saved under the lock, changing only the fields given, and read back by another service', async () => {
      expect(data(await save({ proxy: 'HTTP://Proxy.Corp.Example:3128/', privateGit: true }))).toEqual({
        settings: { onlineInstall: true, proxy: PROXY, privateGit: true, proxyAuthentication: false },
        unreadable: false,
        onlineInstallLocked: false,
        credentialMode: 'memory-only',
        hasSavedCredentials: false,
      });
      expect(spawn.calls.filter((call) => call.args.includes('hold'))).toHaveLength(1);
      expect(data(await save({ onlineInstall: false }))).toMatchObject({
        settings: { onlineInstall: false, proxy: PROXY, privateGit: true },
      });
      expect((await settings(start())).settings).toEqual({
        onlineInstall: false,
        proxy: PROXY,
        privateGit: true,
        proxyAuthentication: false,
      });
      expect(data(await save({ proxy: null }))).toMatchObject({ settings: { proxy: null } });
    });

    it('report a Studio policy that keeps online installs off', async () => {
      service = start({ onlineInstallEnabled: false });
      expect(await settings()).toMatchObject({ settings: { onlineInstall: true }, onlineInstallLocked: true });
    });

    it.each([
      ['INVALID_PROXY', { proxy: 'proxy.corp.example:3128' }],
      ['INVALID_PROXY', { proxy: 'http://:hunter2@proxy.corp.example:3128' }],
      ['INVALID_INPUT', { proxy: null, proxyAuthentication: true }],
      ['INVALID_INPUT', { proxy: 'http://proxy.corp.example', unknown: true }],
      ['INVALID_INPUT', {}],
      ['INVALID_INPUT', 'privateGit'],
    ])('refuse a change with %s before anything starts, and never repeat the proxy', async (code, change) => {
      const reply = await save(change);
      expect(reply).toMatchObject({ ok: false, code });
      expect(JSON.stringify(reply)).not.toMatch(/hunter2|alice|corp\.example/);
      expect(spawn.calls).toEqual([]);
    });

    it('cannot be saved while another change runs, which keeps the settings it started with', async () => {
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runtime.install = async () => {
        await gate;
        return 1;
      };
      const running = await service.request(OWNER, { action: 'install', source: { kind: 'index', name: 'demo-one' } });
      expect(await save({ proxy: PROXY })).toEqual({ ok: false, code: 'BUSY' });
      release();
      expect(await settle(running)).toMatchObject({ code: 'INSTALLER_FAILED' });
      expect(installer()?.env).not.toHaveProperty('PIP_PROXY');
    });

    it('that cannot be read keep online installs closed until saved again', async () => {
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, 'settings.json'), '{ damaged');
      expect(await settings()).toMatchObject({
        settings: { onlineInstall: false, proxy: null, privateGit: false, proxyAuthentication: false },
        unreadable: true,
      });
      const named = { action: 'install', source: { kind: 'index', name: 'demo-one' } };
      expect(await service.request(OWNER, named)).toEqual({ ok: false, code: 'SETTINGS_UNREADABLE' });
      expect(spawn.calls).toEqual([]);
      // A change starts from the closed settings; the screen sends every field after `unreadable`.
      expect(data(await save({ proxy: PROXY }))).toMatchObject({
        settings: { onlineInstall: false, proxy: PROXY, privateGit: false, proxyAuthentication: false },
        unreadable: false,
      });
    });
  });

  describe('online installs', () => {
    it('are refused before anything starts when the user turned them off', async () => {
      data(await save({ onlineInstall: false }));
      const before = spawn.calls.length;
      const git = { action: 'install', source: { kind: 'git', url: 'git+https://git.invalid/owner/demo.git' } };
      for (const source of [{ kind: 'index', name: 'demo-one' }, git.source])
        expect(await service.request(OWNER, { action: 'install', source })).toEqual({
          ok: false,
          code: 'ONLINE_INSTALL_DISABLED',
        });
      expect(spawn.calls.length).toBe(before);
    });

    it('are refused under the lock when another Studio process turned them off in between', async () => {
      runtime.lock = (child) => {
        // The other process saves its settings while this change waits for the lock.
        runtime.lock = undefined;
        void (async () => {
          await mkdir(root, { recursive: true });
          await writeFile(
            path.join(root, 'settings.json'),
            JSON.stringify({
              schema: 'aelix.studio.extensions.settings/1',
              onlineInstall: false,
              proxy: null,
              privateGit: false,
            })
          );
          child.print('held\n');
        })();
      };
      const state = await settle(
        await service.request(OWNER, { action: 'install', source: { kind: 'index', name: 'demo-one' } })
      );
      expect(state).toMatchObject({ phase: 'failed', code: 'ONLINE_INSTALL_DISABLED' });
      expect(installer()).toBeUndefined();
    });

    it('send pip and Git through the proxy the user typed', async () => {
      data(await save({ proxy: PROXY }));
      expect(await installFromIndex()).toMatchObject({ phase: 'switched' });
      expect(installer()?.env).toMatchObject({
        PIP_PROXY: PROXY,
        http_proxy: PROXY,
        https_proxy: PROXY,
        HTTP_PROXY: PROXY,
        HTTPS_PROXY: PROXY,
        no_proxy: '',
        GIT_CONFIG_KEY_1: 'http.proxy',
        GIT_CONFIG_VALUE_1: PROXY,
      });
      // The proxy is in the settings file only, not in what the generation records.
      expect(JSON.stringify(await listing())).not.toContain('proxy.corp.example');
    });

    it('connect directly without a proxy, and never through a system or environment one', async () => {
      service = start({ env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://ambient.invalid:8080' } });
      expect(await installFromIndex()).toMatchObject({ phase: 'switched' });
      const env = installer()?.env ?? {};
      expect(env.no_proxy).toBe('*');
      expect(Object.keys(env).filter((name) => /^(PIP_PROXY|https?_proxy|all_proxy)$/i.test(name))).toEqual([]);
    });

    it('leave a file import offline behind the dead proxy, whatever proxy the user typed', async () => {
      data(await save({ proxy: PROXY, privateGit: true }));
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-file' });
      expect(
        await settle(await service.request(OWNER, { action: 'install', source: { kind: 'file', path: wheel } }))
      ).toMatchObject({ phase: 'switched' });
      const env = installer()?.env ?? {};
      expect(env).toMatchObject({
        PIP_NO_INDEX: '1',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        https_proxy: 'http://127.0.0.1:9',
      });
      expect(env).not.toHaveProperty('PIP_PROXY');
      expect(env).not.toHaveProperty('PIP_INDEX_URL');
      expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
      expect(spawn.calls.some((call) => call.command === 'git')).toBe(false);
    });
  });

  describe('online upgrades', () => {
    const name = 'demo-one';
    const command = { action: 'upgrade', name };
    const savedGeneration = async () => {
      const layout = await locateLayout(root);
      const { record } = await readPointer(layout);
      if (!record) throw new Error('expected installed extension');
      return { record, paths: generationPaths(layout, record.generation, record.binding.pythonMinor) };
    };
    const legacyOrigin = async (requirement?: string) => {
      const { record, paths } = await savedGeneration();
      const info = path.join(paths.site, 'demo_one-1.0.0.dist-info');
      await rm(path.join(info, 'aelix_studio_index.json'));
      const ledger = path.join(info, 'RECORD');
      const content = (await readFile(ledger, 'utf8'))
        .split('\n')
        .filter((line) => !line.includes('aelix_studio_index.json'))
        .join('\n');
      await writeFile(ledger, content);
      record.distributions[name].recordSha256 = createHash('sha256').update(content).digest('hex');
      record.distributions[name].origin = { kind: 'index', indexUrl: 'https://mirror.invalid/simple/', requirement };
      await writeFile(paths.record, JSON.stringify(record));
    };
    const upgrade = (extra = {}) => service.request(OWNER, { ...command, ...extra }).then(settle);
    const planned = (version: string, url = 'https://files.invalid/upgrade.whl') => {
      runtime.pip = async (spec) => {
        const report = spec.args[spec.args.indexOf('--report') + 1];
        await writeFile(
          report,
          JSON.stringify({
            version: '1',
            install: [
              {
                requested: true,
                is_yanked: false,
                metadata: { name, version },
                download_info: {
                  url,
                  archive_info: { hashes: { sha256: '1'.repeat(64) } },
                },
              },
            ],
          })
        );
        return 0;
      };
    };
    const installVersion = async (version: string, requirement: string) => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name, version });
      runtime.install = async (venv) => {
        await installWheel(venv, wheel);
        return 0;
      };
      return settle(
        await service.request(OWNER, {
          action: 'install',
          source: { kind: 'index', requirement, indexUrl: 'https://mirror.invalid/simple/' },
        })
      );
    };

    it('resolves the saved range under the original index and records its spelling after upgrade', async () => {
      const requirement = ' Demo.One >=1, <2 ';
      await installVersion('1.0.0', requirement);
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '1.3.0' });
      runtime.install = async (venv, target) => {
        expect(target).toBe('demo-one @ https://files.invalid/upgrade.whl#sha256=' + '1'.repeat(64));
        await installWheel(venv, wheel);
        return 0;
      };
      planned('1.3.0');
      expect(await upgrade()).toMatchObject({ phase: 'switched' });
      const probe = spawn.calls.find((call) => call.args.includes('--dry-run'));
      expect(probe?.args.at(-1)).toBe('demo-one>=1, <2');
      expect(probe?.env.PIP_INDEX_URL).toBe('https://mirror.invalid/simple/');
      expect((await listing()).extensions[0]).toMatchObject({
        version: '1.3.0',
        upgrade: 'available',
        origin: { requirement },
      });
    });

    it('checks for updates without allocating a generation when already latest', async () => {
      await installFromIndex();
      const before = await listing();
      const count = spawn.calls.length;
      planned('1.0.0');
      expect(await upgrade()).toMatchObject({ phase: 'already_latest' });
      expect(await listing()).toEqual(before);
      const venv = spawn.calls.slice(count).filter((call) => call.args.includes('venv'));
      expect(venv).toHaveLength(1);
      expect(venv[0]?.cwd).toContain(path.join('artifacts', '.staging-upgrade-'));
      expect(await readdir(path.join(root, 'artifacts'))).toEqual([]);
    });

    it('never replaces a newer installed version with an older index result', async () => {
      await installVersion('1.4+local.10', name);
      const before = await listing();
      planned('1.4+local.2');
      expect(await upgrade()).toMatchObject({ phase: 'already_latest' });
      expect(await listing()).toEqual(before);
    });

    it('does not mistake an unreachable index for an up-to-date installation', async () => {
      await installFromIndex();
      runtime.pip = async (spec) => (spec.args.includes('--ignore-installed') ? 1 : 0);
      expect(await upgrade()).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
    });

    it.each(['==', '==='])('refuses an exact %s requirement even with allowUnpin', async (op) => {
      await installVersion('1.0.0', name + op + '1.0.0');
      await save({ proxy: PROXY, proxyAuthentication: true });
      expect((await listing()).extensions[0]?.upgrade).toBe('pinned');
      const count = spawn.calls.length;
      expect(await upgrade({ allowUnpin: true })).toMatchObject({ code: 'PINNED' });
      expect(spawn.calls.slice(count).some((call) => call.args.includes('venv'))).toBe(false);
    });

    it('requires confirmation for legacy records, and saves the name when that upgrade succeeds', async () => {
      await installFromIndex();
      await legacyOrigin();
      await save({ proxy: PROXY, proxyAuthentication: true });
      expect((await listing()).extensions[0]?.upgrade).toBe('confirmation_required');
      expect(await upgrade()).toMatchObject({ code: 'PIN_UNKNOWN' });
      await save({ proxy: null });
      planned('2.0.0');
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '2.0.0' });
      runtime.install = async (venv) => {
        await installWheel(venv, wheel);
        return 0;
      };
      expect(await upgrade({ allowUnpin: true })).toMatchObject({ phase: 'switched' });
      expect((await listing()).extensions[0]).toMatchObject({ upgrade: 'available', origin: { requirement: name } });
    });

    it.each([{ requirement: 'demo-one>=0' }, { indexUrl: 'https://other.invalid/simple/' }])(
      'rejects a valid index record mutation before starting the installer %j',
      async (tampered) => {
        await installFromIndex();
        const { record, paths } = await savedGeneration();
        record.distributions[name].origin = {
          kind: 'index',
          indexUrl: 'https://pypi.org/simple/',
          requirement: name,
          ...tampered,
        };
        await writeFile(paths.record, JSON.stringify(record));
        const count = spawn.calls.length;
        const previous = await listing();
        expect(await upgrade()).toMatchObject({ code: 'UPGRADE_SOURCE_MISMATCH' });
        expect(spawn.calls.slice(count).some((call) => call.args.includes('venv'))).toBe(false);
        expect(await listing()).toEqual(previous);
      }
    );

    it('rejects a missing index source copy still listed in RECORD before probing', async () => {
      expect((await installFromIndex()).phase).toBe('switched');
      const { paths } = await savedGeneration();
      await rm(path.join(paths.site, 'demo_one-1.0.0.dist-info', 'aelix_studio_index.json'));
      const count = spawn.calls.length;
      const before = await listing();
      expect(await upgrade()).toMatchObject({ code: 'UPGRADE_SOURCE_MISMATCH' });
      expect(spawn.calls.slice(count).some((call) => call.args.includes('--dry-run'))).toBe(false);
      expect(await listing()).toEqual(before);
    });

    it('rejects a Git installation with a forged index origin before probing', async () => {
      const url = 'https://git.invalid/demo.git';
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '1.0.0' });
      runtime.install = async (venv) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_one-1.0.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url, vcs_info: { vcs: 'git', commit_id: 'b'.repeat(40) } })
        );
        return 0;
      };
      const git = { action: 'install', source: { kind: 'git', url } };
      expect((await settle(await service.request(OWNER, git))).phase).toBe('switched');
      const { record, paths } = await savedGeneration();
      record.distributions[name].origin = {
        kind: 'index',
        indexUrl: 'https://other.invalid/simple/',
        requirement: name,
      };
      await writeFile(paths.record, JSON.stringify(record));
      const count = spawn.calls.length;
      expect(await upgrade()).toMatchObject({ code: 'UPGRADE_SOURCE_MISMATCH' });
      expect(spawn.calls.slice(count).some((call) => call.args.includes('--dry-run'))).toBe(false);
    });

    it.each(['file', 'file and RECORD'])(
      'rejects a load check that changes the %s before switching',
      async (damage) => {
        expect((await installFromIndex()).phase).toBe('switched');
        const before = await listing();
        const wheel = await writeWheel(path.join(scratch, 'wheels'), {
          name,
          version: '2.0.0',
          files: { 'upgrade-data.txt': 'original' },
        });
        const original = createHash('sha256').update('original').digest('base64url');
        let file = '';
        let ledger = '';
        runtime.install = async (venv) => {
          await installWheel(venv, wheel);
          file = path.join(venv.site, 'upgrade-data.txt');
          ledger = path.join(venv.site, 'demo_one-2.0.0.dist-info', 'RECORD');
          const text = (await readFile(ledger, 'utf8')).replace(
            'upgrade-data.txt,,',
            `upgrade-data.txt,sha256=${original},8`
          );
          await writeFile(ledger, text);
          return 0;
        };
        let loads = 0;
        runtime.beforeLoad = async () => {
          loads += 1;
          if (loads !== 2) return;
          await writeFile(file, 'modified');
          if (damage === 'file and RECORD') {
            const changed = createHash('sha256').update('modified').digest('base64url');
            await writeFile(ledger, (await readFile(ledger, 'utf8')).replace(original, changed));
          }
        };
        planned('2.0.0');
        expect(await upgrade()).toMatchObject({ phase: 'failed', code: 'GENERATION_MODIFIED' });
        expect(loads).toBe(2);
        expect(await listing()).toEqual(before);
      }
    );

    it('hands a signed archive to pip privately and masks failure output', async () => {
      expect((await installFromIndex()).phase).toBe('switched');
      const url = 'https://files.invalid/upgrade.whl?sig=fixture-signature';
      const digest = '1'.repeat(64);
      planned('2.0.0', url);
      runtime.install = async (_venv, target, _spec, print) => {
        expect(target).toBe(`demo-one @ ${url}#sha256=${digest}`);
        print(`Download failed at ${url}#sha256=${digest} and /upgrade.whl?sig=fixture-signature\n`);
        return 1;
      };
      const start = spawn.calls.length;
      const state = await upgrade();
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      const applied = spawn.calls.slice(start).find((call) => call.args.includes('--studio-archive-stdin'));
      expect(applied).toBeDefined();
      expect(JSON.stringify(applied)).not.toContain('fixture-signature');
      expect(JSON.stringify(state)).not.toContain('fixture-signature');
      expect(state.output).toContain(`#sha256=${digest}`);
      expect(state.output).toContain('/upgrade.whl?***');
    });

    it('masks a relative signed URL from a failed pip probe', async () => {
      expect((await installFromIndex()).phase).toBe('switched');
      runtime.pip = async (_spec, child) => {
        child.complain('ERROR: fetching ../files/pkg.whl?X-Amz-Signature=');
        child.complain('private-probe-signature&X-Amz-Expires=60 failed\n');
        return 1;
      };
      const state = await upgrade();
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      expect(state.output).toContain('../files/pkg.whl?*** failed');
      expect(JSON.stringify(state)).not.toContain('private-probe-signature');
    });

    it('refuses a new version whose build needs a private Git dependency the way an install does', async () => {
      expect((await installFromIndex()).phase).toBe('switched');
      const before = await listing();
      // A source archive is built while pip resolves the upgrade, before anything is installed.
      runtime.pip = async (_spec, child) => {
        child.complain("      ERROR: Failed to build 'private-lib' when git clone 'ssh://git@h.invalid/r.git' /d\n");
        child.complain("ERROR: Failed to build 'first' when installing build dependencies for first\n");
        return 1;
      };
      const state = await upgrade();
      expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_DEPENDENCY', detail: ['private-lib'] });
      expect(state.output).toContain('installing build dependencies');
      expect(await listing()).toEqual(before);
    });

    it('checks an installed local version against a mutated legacy requirement', async () => {
      await installVersion('1.0.0', name);
      await legacyOrigin('demo-one>=2');
      expect(await upgrade()).toMatchObject({ code: 'UPGRADE_SOURCE_MISMATCH' });
    });

    it('normalizes a numeric local pin and sends mixed-case .Git versions as package requirements', async () => {
      let selected = '';
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '1.0+build.1.git' });
      runtime.install = async (venv, target) => {
        selected = target;
        await installWheel(venv, wheel);
        return 0;
      };
      const state = await settle(
        await service.request(OWNER, {
          action: 'install',
          source: { kind: 'index', requirement: 'demo-one==1.0+build.01.Git' },
        })
      );
      expect(state.phase).toBe('switched');
      expect(selected).toBe('demo-one(==1.0+build.01.Git)');
      expect(await upgrade()).toMatchObject({ code: 'PINNED' });
    });

    it('rejects a resolution report over one MiB before creating a generation', async () => {
      await installFromIndex();
      runtime.pip = async (spec) => {
        await writeFile(spec.args[spec.args.indexOf('--report') + 1], ' '.repeat(1024 * 1024 + 1));
        return 0;
      };
      const initial = await listing();
      expect(await upgrade()).toMatchObject({ code: 'UPGRADE_RESPONSE_TOO_LARGE' });
      expect(await listing()).toEqual(initial);
    });

    it('refuses to go online when settings or Studio policy disable installs', async () => {
      await installFromIndex();
      const disabled = start({ onlineInstallEnabled: false });
      expect(await disabled.request(OWNER, command)).toMatchObject({ code: 'ONLINE_INSTALL_DISABLED' });
      await save({ onlineInstall: false });
      const count = spawn.calls.length;
      expect(await service.request(OWNER, command)).toMatchObject({ code: 'ONLINE_INSTALL_DISABLED' });
      expect(spawn.calls).toHaveLength(count);
    });

    it('refuses to upgrade a file origin', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name });
      const state = await settle(
        await service.request(OWNER, { action: 'install', source: { kind: 'file', path: wheel } })
      );
      expect(state.phase).toBe('switched');
      expect((await listing()).extensions[0]?.upgrade).toBeUndefined();
      expect(await upgrade()).toMatchObject({ code: 'UPGRADE_UNAVAILABLE' });
    });

    it('keeps the pointer and old version when the upgraded extension fails to load', async () => {
      await installFromIndex();
      const before = await listing();
      planned('2.0.0');
      const broken = await writeWheel(path.join(scratch, 'wheels'), { name, version: '2.0.0' });
      runtime.install = async (venv) => {
        await installWheel(venv, broken);
        return 0;
      };
      runtime.managedError = 'broken extension';
      expect(await upgrade()).toMatchObject({ phase: 'failed', code: 'MANAGED_EXTENSION_INVALID' });
      expect(await listing()).toEqual(before);
      expect(await readdir(path.join(root, 'generations'))).toEqual([before.current]);
    });

    it('refuses a result outside the requested range before it can become current', async () => {
      await installVersion('1.0.0', name + '>=1,<2');
      const before = await listing();
      planned('2.0.0');
      const outside = await writeWheel(path.join(scratch, 'wheels'), { name, version: '2.0.0' });
      runtime.install = async (venv) => {
        await installWheel(venv, outside);
        return 0;
      };
      expect(await upgrade()).toMatchObject({ phase: 'failed', code: 'REQUEST_MISMATCH' });
      expect(await listing()).toEqual(before);
    });
  });

  it.each(['missing', 'changed'] as const)(
    'rejects a candidate with a %s file still listed by another distribution',
    async (damage) => {
      const filename = 'dependency.dat';
      const recordFile = 'demo_dependency-0.1.0.dist-info';
      const dependency = await writeWheel(path.join(scratch, 'wheels'), {
        name: 'demo-dependency',
        extension: false,
        files: { [filename]: 'present' },
      });
      const first = await writeWheel(path.join(scratch, 'wheels'), { name: 'first' });
      runtime.install = async (venv) => {
        await installWheel(venv, first);
        await installWheel(venv, dependency);
        const ledger = path.join(venv.site, recordFile, 'RECORD');
        const hash = createHash('sha256').update('present').digest('base64url');
        await writeFile(
          ledger,
          (await readFile(ledger, 'utf8')).replace(filename + ',,', filename + ',sha256=' + hash + ',7')
        );
        return 0;
      };
      const command = { action: 'install', source: { kind: 'index', name: 'first' } };
      expect((await settle(await service.request(OWNER, command))).phase).toBe('switched');
      const before = await listing();
      const replacement = await writeWheel(path.join(scratch, 'wheels'), { name: 'first', version: '2.0.0' });
      runtime.install = async (venv) => {
        await installWheel(venv, replacement);
        const file = path.join(venv.site, filename);
        if (damage === 'missing') await rm(file);
        else await writeFile(file, 'changed');
        return 0;
      };
      const state = await settle(await service.request(OWNER, command));
      expect(state).toMatchObject({ code: 'GENERATION_MODIFIED' });
      expect(await listing()).toEqual(before);
    }
  );

  describe('private Git', () => {
    const user = { PATH: '/usr/bin', HOME: '/Users/someone', SSH_AUTH_SOCK: '/private/tmp/agent.sock' };
    const answerGitConfig = (): void => {
      runtime.git = (spec, child) => {
        if (spec.args[0] === 'config') child.print('credential.helper\nosxkeychain\0alias.st\nstatus\0');
        child.exit(0);
      };
    };

    it('stays out while off: no agent, no credential lookup, the isolated SSH command', async () => {
      service = start({ env: user });
      answerGitConfig();
      expect(await installFromIndex()).toMatchObject({ phase: 'switched' });
      expect(spawn.calls.some((call) => call.command === 'git')).toBe(false);
      expect(installer()?.env).not.toHaveProperty('SSH_AUTH_SOCK');
      expect(installer()?.env.GIT_SSH_COMMAND).toContain('-o IdentityAgent=none');
    });

    it('when on, still keeps a name install as isolated as before: it has no repository to sign in to', async () => {
      service = start({ env: { ...user, DBUS_SESSION_BUS_ADDRESS: 'x' } });
      answerGitConfig();
      data(await save({ privateGit: true }));
      expect(await installFromIndex()).toMatchObject({ phase: 'switched' });
      expect(spawn.calls.some((call) => call.command === 'git')).toBe(false);
      const env = installer()?.env ?? {};
      for (const name of ['SSH_AUTH_SOCK', 'GCM_INTERACTIVE', 'DBUS_SESSION_BUS_ADDRESS'])
        expect(env).not.toHaveProperty(name);
      expect(env.GIT_SSH_COMMAND).toContain('-o IdentityAgent=none');
      expect(Object.values(env)).not.toContain('osxkeychain');
      expect(env).toMatchObject({ GIT_CONFIG_KEY_4: 'protocol.ssh.allow', GIT_CONFIG_VALUE_4: 'user' });
    });
  });

  describe('private Git credential values (Studio #173)', () => {
    const user = { PATH: '/usr/bin', HOME: '/Users/someone' };
    const VALUE = 's3cr3t+Studio/Test:Value';
    const answer = (entries: string): void => {
      runtime.git = (spec, child) => {
        if (spec.args[0] === 'config') child.print(entries);
        child.exit(0);
      };
    };
    const install = async (): Promise<ExtensionOperation> =>
      settle(
        await service.request(OWNER, {
          action: 'install',
          source: { kind: 'git', url: 'git+https://git.invalid/owner/demo.git' },
        })
      );

    it('withholds real Git and helper diagnostics from the failure, service logs and poll model', async () => {
      const server = createServer((_req, res) =>
        res.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end()
      );
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const helper = path.join(scratch, 'fixture-helper');
      const marker = path.join(scratch, 'helper-ran');
      const log = vi.fn();
      const fetch = vi.spyOn(checkout, 'fetchGitSource');
      try {
        await writeFile(
          helper,
          `#!/bin/sh\necho "$1 $2 $HOME" > '${marker}'\necho '${VALUE}' >&2\nprintf 'quit=%s\\n' '${VALUE}'\nexit 37\n`,
          { mode: 0o700 }
        );
        // Use a loopback origin; the service accepts only HTTPS, SSH, Git or file source URLs.
        service = start({
          log,
          env: { HOME: scratch },
          spawn: (spec) => {
            if (spec.command !== 'git' || spec.args[0] !== 'clone') return spawn(spec);
            return spawnChild({
              ...spec,
              args: [
                '-c',
                'protocol.http.allow=always',
                '-c',
                `url.${local}.insteadOf=https://git.invalid/`,
                ...spec.args,
              ],
            });
          },
        });
        await writeFile(
          path.join(scratch, '.gitconfig'),
          `[credential]\n helper =\n helper = "${helper} qZ"\n username = x y\n`
        );
        data(await save({ privateGit: true }));
        const state = await install();
        // The helper has the user's HOME, not the one of Studio's Git.
        expect(await readFile(marker, 'utf8')).toBe(`qZ get ${scratch}\n`);
        expect(state).toMatchObject({
          phase: 'failed',
          code: 'GIT_FETCH_FAILED',
          gitDiagnostic: 'helper',
          gitStep: 'clone',
        });
        expect(state.output).toBeUndefined();
        const failure = await fetch.mock.results[0].value.catch((error: unknown) => error);
        expect(failure).toMatchObject({ code: 'GIT_FETCH_FAILED', gitDiagnostic: 'helper', output: undefined });
        for (const value of [VALUE, 'qZ', 'x y']) expect(JSON.stringify([state, failure])).not.toContain(value);
        expect(log).not.toHaveBeenCalled();
        expect(installer()).toBeUndefined();
        expect(await readdir(path.join(root, 'artifacts'))).toEqual([]);
      } finally {
        fetch.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('refuses a setting that holds a password before any installer runs, naming no value', async () => {
      service = start({ env: user });
      answer("credential.helper\n!cat <<'END'\ncredential=hunter22\nEND\n:\0");
      data(await save({ privateGit: true }));
      const state = await install();
      expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_INLINE_SECRET' });
      expect(JSON.stringify(state)).not.toContain('hunter22');
      expect(installer()).toBeUndefined();
      expect(spawn.calls.filter((call) => call.command === 'git').map((call) => call.args[0])).toEqual(['config']);
    });

    it('leaves a public Git install as it was: no helper, no masks', async () => {
      service = start({ env: user });
      answer(`credential.helper\n/opt/helper --account ${VALUE}\0`);
      runtime.install = async (_venv, _wheel, _spec, print) => {
        print(`error: ${VALUE}\n`);
        return 1;
      };
      const state = await install();
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      // Private Git is off: the user's helpers were never read, so nothing of theirs is masked.
      expect(state.output).toContain(VALUE);
      expect(spawn.calls.some((call) => call.command === 'git')).toBe(false);
    });
  });

  describe('git subdirectories', () => {
    let repository = '';
    let commit = '';
    const git = async (cwd: string, ...args: string[]): Promise<string> =>
      (
        await run('git', ['-c', 'user.name=Studio Test', '-c', 'user.email=studio@test.invalid', ...args], {
          cwd,
          env: { PATH: '/usr/bin:/bin', HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' },
        })
      ).stdout.trim();
    beforeEach(async () => {
      repository = path.join(scratch, 'repo');
      await mkdir(path.join(repository, 'packages', 'demo'), { recursive: true });
      await writeFile(path.join(repository, 'packages', 'demo', 'pyproject.toml'), '[project]\nname = "demo-sub"\n');
      await mkdir(path.join(scratch, 'outside'));
      await symlink(path.join(scratch, 'outside'), path.join(repository, 'packages', 'escape'));
      await git(scratch, 'init', '--quiet', '--initial-branch=main', repository);
      await git(repository, 'add', '-A');
      await git(repository, 'commit', '--quiet', '-m', 'first');
      commit = await git(repository, 'rev-parse', 'HEAD');
    });
    const request = (subdirectory: unknown) => ({
      action: 'install',
      source: { kind: 'git', url: 'git+' + pathToFileURL(repository).href + '@main', subdirectory },
    });

    it.each([undefined, 'packages/demo'])(
      'gives only Studio network Git access to the user configuration (path %s)',
      async (subdirectory) => {
        const home = path.join(scratch, 'user-home');
        await mkdir(home);
        await writeFile(path.join(home, '.gitconfig'), '[credential]\n\thelper = osxkeychain\n');
        service = start({
          env: {
            PATH: '/usr/bin',
            HOME: home,
            SSH_AUTH_SOCK: '/private/tmp/agent.sock',
            DBUS_SESSION_BUS_ADDRESS: 'fixture-bus',
            GIT_SSH_COMMAND: 'ssh -i /elsewhere',
          },
        });
        data(await save({ privateGit: true }));
        const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-sub' });
        runtime.install = async (venv, requested) => {
          await installWheel(venv, wheel);
          await writeFile(
            path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
            JSON.stringify({ url: pathToFileURL(requested).href, dir_info: {} })
          );
          return 0;
        };
        expect(await settle(await service.request(OWNER, request(subdirectory)))).toMatchObject({ phase: 'switched' });
        expect(spawn.calls.find((call) => call.command === 'git' && call.args[0] === 'config')?.env.HOME).toBe(home);
        const clone = spawn.calls.find((call) => call.command === 'git' && call.args[0] === 'clone');
        expect(clone?.env.SSH_AUTH_SOCK).toBe('/private/tmp/agent.sock');
        expect(clone?.env).toMatchObject({
          GCM_INTERACTIVE: 'never',
          GIT_SSH_COMMAND: '/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no',
          GIT_CONFIG_KEY_4: 'protocol.ssh.allow',
          GIT_CONFIG_VALUE_4: 'always',
          GIT_CONFIG_GLOBAL: '/dev/null',
        });
        expect(clone?.env.DBUS_SESSION_BUS_ADDRESS).toBe(process.platform === 'linux' ? 'fixture-bus' : undefined);
        expect(Object.values(clone?.env ?? {})).toContain(
          gitCredentialEntries([['credential.helper', 'osxkeychain']], { HOME: home })[0][1]
        );
        // Reading the clone reaches no remote: no credentials there either.
        const read = spawn.calls.find((call) => call.command === 'git' && call.args[0] === 'rev-parse');
        expect(read?.env).not.toHaveProperty('SSH_AUTH_SOCK');
        const env = installer()?.env ?? {};
        expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
        expect(env.HOME).not.toBe(home);
        expect(env.HOME).not.toBe(clone?.env.HOME);
        expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
        expect(env.GIT_SSH_COMMAND).toContain('IdentityAgent=none');
        expect(env.GIT_CONFIG_VALUE_4).toBe('user');
        expect(env).not.toHaveProperty('GCM_INTERACTIVE');
        expect(env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS');
        expect(env.PATH).toBe('/usr/bin:/bin');
        expect(Object.values(env).join('\n')).not.toContain('osxkeychain');
        // Nor the user's HOME, which only the credential helpers of Studio's Git get.
        expect(Object.values(env).join('\n')).not.toContain(home);
        expect(Object.values(clone?.env ?? {}).join('\n')).toContain(`HOME='${home}'`);
      }
    );

    it('leaves out a secret for another host, and says so when a submodule there needs the sign-in', async () => {
      const server = createServer((_req, res) =>
        res.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end()
      );
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const other = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const submodule = '[submodule "lib"]\n\tpath = lib\n\turl = https://other.invalid/lib.git\n';
        await writeFile(path.join(repository, '.gitmodules'), submodule);
        await git(repository, 'add', '.gitmodules');
        await git(repository, 'update-index', '--add', '--cacheinfo', `160000,${commit},lib`);
        await git(repository, 'commit', '-qm', 'add a submodule on another host');
        const home = path.join(scratch, 'user-home');
        await mkdir(home);
        // The empty helper comes first, so the system's own, a keychain on macOS, is never asked.
        await writeFile(
          path.join(home, '.gitconfig'),
          `[credential]\n\thelper =\n[credential "${other}"]\n\thelper = "!f() { echo username=u; echo password=hunter22; }; f"\n`
        );
        // The root comes from the local repository, the submodule from the server that wants a sign-in.
        const rewrites = [
          'protocol.http.allow=always',
          `url.${pathToFileURL(repository).href}.insteadOf=https://git.invalid/owner/demo.git`,
          `url.${other}/.insteadOf=https://other.invalid/`,
        ].flatMap((setting) => ['-c', setting]);
        const steps: string[] = [];
        service = start({
          env: { PATH: '/usr/bin', HOME: home },
          spawn: (spec) => {
            if (spec.command !== 'git') return spawn(spec);
            steps.push(spec.args[0]);
            return spawn({ ...spec, args: [...rewrites, ...spec.args] });
          },
        });
        data(await save({ privateGit: true }));
        const state = await settle(
          await service.request(OWNER, {
            action: 'install',
            source: { kind: 'git', url: 'git+https://git.invalid/owner/demo.git@main' },
          }),
          6000
        );
        // The entry did not stop the install at once: the root was fetched before the submodule asked for it.
        expect(steps).toEqual(expect.arrayContaining(['clone', 'checkout', 'submodule']));
        expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_INLINE_SECRET' });
        expect(JSON.stringify([state, spawn.calls.map((call) => call.env)])).not.toContain('hunter22');
        expect(installer()).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it.each([
      [1, 'INSTALLER_FAILED'],
      [2, 'INSTALLER_NOT_RUN'],
    ])(
      'shows what the installer of a private Git install printed (exit %i), which holds no credential value',
      async (exit, code) => {
        const home = path.join(scratch, 'user-home');
        const sentinel = 'fixture-credential-5be1';
        await mkdir(home);
        await writeFile(
          path.join(home, '.gitconfig'),
          `[credential]\n\thelper = /opt/fixture/helper --account ${sentinel}\n\tusername = ${sentinel}\n`
        );
        service = start({ env: { PATH: '/usr/bin', HOME: home, SSH_AUTH_SOCK: path.join(home, 'agent.sock') } });
        data(await save({ privateGit: true }));
        let environment = '';
        runtime.install = async (_venv, _target, spec, print) => {
          environment = JSON.stringify(spec.env);
          print(`${environment}\n`);
          print('ERROR: ResolutionImpossible: fixture-dependency conflicts with the bundle\n');
          print('fatal: unable to access https://someone:fixture-token@git.example.invalid/dep/\n');
          return exit;
        };
        const state = await settle(await service.request(OWNER, request(undefined)));
        expect(state).toMatchObject({ phase: 'failed', code });
        expect(state.gitDiagnostic).toBeUndefined();
        // Masked as every installer output is: URL credentials, never the installer's own words.
        expect(state.output).toContain('ResolutionImpossible: fixture-dependency conflicts with the bundle');
        expect(state.output).toContain('https://***@git.example.invalid/dep/');
        expect(environment).not.toContain(sentinel);
        expect(JSON.stringify(state)).not.toContain(sentinel);
      }
    );

    it('installs from a checked copy of Studio checkout and records repository, verified commit and path', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-sub' });
      let target = '';
      let stagedDuringInstall: string[] = [];
      runtime.install = async (venv, requested) => {
        target = requested;
        stagedDuringInstall = await readdir(path.join(root, 'artifacts'));
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(requested).href, dir_info: {} })
        );
        return 0;
      };
      const state = await settle(await service.request(OWNER, request('packages/demo')));
      expect(state).toMatchObject({ phase: 'switched' });
      // native installs from the copy; the clone is already gone by then.
      const artifacts = await realpath(path.join(root, 'artifacts'));
      expect(stagedDuringInstall).toEqual([expect.stringMatching(/^\.staging-source-[0-9a-f]{12}$/)]);
      expect(target).toBe(path.join(artifacts, stagedDuringInstall[0], 'packages', 'demo'));
      expect(installer()?.args.slice(-3)).toEqual(['install', target, '--yes']);
      // The lock holder removed both staging directories; nothing stays in the generation either.
      const removals = spawn.children
        .filter((_child, index) => spawn.calls[index].args.includes('hold'))
        .flatMap((child) => child.written)
        .join('');
      expect(removals).toContain(`"path":"artifacts/${stagedDuringInstall[0]}"`);
      expect(removals).toMatch(/"path":"artifacts\/\.staging-git-[0-9a-f]{12}"/);
      expect(await readdir(artifacts)).toEqual([]);
      expect(await readdir(path.join(root, 'generations', state.generation ?? '', 'install-work'))).toEqual([]);
      expect((await listing()).extensions[0].origin).toEqual({
        kind: 'git',
        url: 'git+' + pathToFileURL(repository).href + '@main',
        commit,
        indexUrl: 'https://pypi.org/simple/',
        subdirectory: 'packages/demo',
      });
      const record = JSON.parse(
        await readFile(path.join(root, 'generations', state.generation ?? '', 'generation.json'), 'utf8')
      ) as { distributions: Record<string, { origin?: { subdirectory?: string } }> };
      expect(record.distributions['demo-sub'].origin?.subdirectory).toBe('packages/demo');
    });

    describe('a Git dependency the installer would need private Git for (Studio #173)', () => {
      const reference = 'helper-lib @ git+ssh://git@git.example.invalid/org/helper-lib.git';
      const project = async (text: string): Promise<void> => {
        await writeFile(path.join(repository, 'pyproject.toml'), text);
        await git(repository, 'add', '-A');
        await git(repository, 'commit', '-qm', 'declare the dependencies');
      };
      const failingInstaller = (): void => {
        runtime.install = async (_venv, _target, _spec, print) => {
          print('fixture installer ran\n');
          return 1;
        };
      };

      it.each([
        [
          '[project] dependencies',
          `[project]\nname = "demo-sub"\nversion = "0.1.0"\ndependencies = ["${reference}"]\n`,
        ],
        [
          '[build-system] requires',
          `[build-system]\nrequires = ["setuptools>=61", "${reference}"]\nbuild-backend = "setuptools.build_meta"\n`,
        ],
      ])('refuses a private Git install that names one in %s, before anything is built', async (where, text) => {
        await project(text);
        data(await save({ privateGit: true }));
        failingInstaller();
        const state = await settle(await service.request(OWNER, request(undefined)));
        // The screen shows the detail: the name and where it is declared, no sentence and no address.
        expect(state).toMatchObject({
          phase: 'failed',
          code: 'PRIVATE_GIT_DEPENDENCY',
          detail: [`helper-lib (${where})`],
        });
        expect(JSON.stringify(state)).not.toContain('git.example.invalid');
        expect(installer()).toBeUndefined();
        expect(await readdir(path.join(root, 'artifacts'))).toEqual([]);
      });

      it.each([
        ['installs one anyone can read, such as a public fork, on the root’s host', 0, 'INSTALLER_FAILED'],
        ['refuses one on the root’s host that asks for a sign-in', 128, 'PRIVATE_GIT_DEPENDENCY'],
      ])('%s, after one credential-less probe', async (_case, probeExit, code) => {
        // The root is reached over HTTPS; the test serves it from the local repository.
        const home = path.join(scratch, 'user-home');
        await mkdir(home);
        await writeFile(path.join(home, '.gitconfig'), '[credential]\n\thelper = osxkeychain\n');
        const probes: Parameters<typeof spawn>[0][] = [];
        const rewrite = `url.${pathToFileURL(repository).href}.insteadOf=https://git.invalid/owner/demo.git`;
        service = start({
          env: { PATH: '/usr/bin', HOME: home, SSH_AUTH_SOCK: path.join(home, 'agent.sock') },
          spawn: (spec) => {
            if (spec.command !== 'git') return spawn(spec);
            if (!spec.args.includes('ls-remote')) return spawn({ ...spec, args: ['-c', rewrite, ...spec.args] });
            probes.push(spec);
            return scriptedSpawn((_spec, child) => child.exit(probeExit))(spec);
          },
        });
        await project(
          '[project]\nname = "demo-sub"\nversion = "0.1.0"\n' +
            'dependencies = ["lib @ git+https://git.invalid/someone-else/lib.git@v1"]\n'
        );
        data(await save({ privateGit: true }));
        failingInstaller();
        const state = await settle(
          await service.request(OWNER, {
            action: 'install',
            source: { kind: 'git', url: 'git+https://git.invalid/owner/demo.git@main' },
          })
        );
        expect(state).toMatchObject({ phase: 'failed', code });
        expect(probes.map((probe) => probe.args)).toEqual([
          ['-c', 'protocol.version=2', 'ls-remote', 'https://git.invalid/someone-else/lib.git', 'HEAD'],
        ]);
        // The probe runs as the installer would: no helper of the user's, no askpass, no prompt, no agent.
        const env = probes[0].env;
        expect(env).toMatchObject({ GIT_ASKPASS: '/usr/bin/false', GIT_TERMINAL_PROMPT: '0' });
        expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
        expect(Object.values(env).some((value) => value.includes('osxkeychain'))).toBe(false);
      });

      // What the project does not declare (a dependency's own, a name install's) only pip finds.
      const stoppedAt = (requirement: string): void => {
        runtime.install = async (_venv, _target, _spec, print) => {
          print(`Collecting helper-lib @ git+ssh://git@git.example.invalid/org/helper-lib.git (from middle)\n`);
          print('  git@git.example.invalid: Permission denied (publickey).\n');
          print(
            `ERROR: Failed to build '${requirement}' when git clone --quiet 'ssh://git@git.example.invalid/r' /d\n`
          );
          return 1;
        };
      };

      it.each([
        ['a name install', () => ({ action: 'install', source: { kind: 'index', name: 'first' } })],
        ['a public Git install', () => request(undefined)],
      ])('gives the same refusal, with the output, when only pip finds one: %s', async (_case, command) => {
        stoppedAt('helper-lib');
        const state = await settle(await service.request(OWNER, command()));
        expect(state).toMatchObject({
          phase: 'failed',
          code: 'PRIVATE_GIT_DEPENDENCY',
          detail: ['helper-lib'],
        });
        expect(state.output).toContain('(from middle)');
        expect((await listing()).extensions).toEqual([]);
      });

      it('gives the same refusal to a private Git install whose dependency needs another one', async () => {
        await project('[project]\nname = "demo-sub"\nversion = "0.1.0"\ndependencies = ["middle"]\n');
        data(await save({ privateGit: true }));
        stoppedAt('helper-lib');
        const state = await settle(await service.request(OWNER, request(undefined)));
        expect(state).toMatchObject({ phase: 'failed', code: 'PRIVATE_GIT_DEPENDENCY' });
        // No Git access of the user reached the installer that met it.
        expect(installer()?.env.GIT_SSH_COMMAND).toContain('-o IdentityAgent=none');
      });

      it('keeps the installer’s own failure when the repository being installed asks for the sign-in', async () => {
        stoppedAt('git+' + pathToFileURL(repository).href);
        const state = await settle(await service.request(OWNER, request(undefined)));
        expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      });

      it('goes on to the installer when the build backend computes the dependencies', async () => {
        await project('[project]\nname = "demo-sub"\ndynamic = ["dependencies", "version"]\n');
        data(await save({ privateGit: true }));
        failingInstaller();
        const state = await settle(await service.request(OWNER, request(undefined)));
        expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
        expect(state.output).toContain('fixture installer ran');
      });

      it('leaves a public Git install to pip, as before', async () => {
        await project(`[project]\nname = "demo-sub"\nversion = "0.1.0"\ndependencies = ["${reference}"]\n`);
        failingInstaller();
        const state = await settle(await service.request(OWNER, request(undefined)));
        expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
        expect(installer()?.args).toContain('git+' + pathToFileURL(repository).href + '@main');
      });
    });

    it('finishes a public subdirectory install whose clone the lock holder cannot remove, and says so', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-sub' });
      runtime.install = async (venv, requested) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(requested).href, dir_info: {} })
        );
        return 0;
      };
      runtime.holderFails = (change) =>
        change.op === 'remove' && (change.path ?? '').startsWith('artifacts/.staging-git-');
      const state = await settle(await service.request(OWNER, request('packages/demo')));
      expect(state).toMatchObject({
        phase: 'switched',
        detail: ['the temporary clone could not be removed; the next change removes it'],
      });
      expect((await listing()).extensions.map((extension) => extension.distribution)).toEqual(['demo-sub']);
    });

    it('builds a root private checkout with real pip, records its URL and commit, and upgrades the same version', async () => {
      const home = path.join(scratch, 'git-home');
      const sentinel = 'fixture-account-32c918';
      await mkdir(home);
      await writeFile(path.join(home, '.gitconfig'), `[credential]\n username = ${sentinel}\n`);
      service = start({ env: { HOME: home, SSH_AUTH_SOCK: path.join(home, 'fixture-agent') } });
      data(await save({ privateGit: true }));
      const wheel = await writeWheel(path.join(repository, 'dist'), { name: 'demo-sub' });
      await writeFile(
        path.join(repository, 'pyproject.toml'),
        '[build-system]\nrequires=[]\nbuild-backend="fixture_backend"\nbackend-path=["."]\n'
      );
      // The backend receives only the fixture's hex encoding for its assertion. Check all
      // Studio-owned state including the checkout, the candidate, its HOME and its work dir.
      await writeFile(
        path.join(repository, 'fixture_backend.py'),
        [
          'import os, shutil',
          'from pathlib import Path',
          'def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):',
          `    marker = bytes.fromhex("${Buffer.from(sentinel).toString('hex')}")`,
          '    assert all(marker not in value for value in os.environb.values())',
          '    assert "SSH_AUTH_SOCK" not in os.environ and "DBUS_SESSION_BUS_ADDRESS" not in os.environ',
          `    for base, dirs, files in os.walk(${JSON.stringify(root)}):`,
          '        for name in files:',
          '            file = Path(base, name)',
          '            if not file.is_symlink() and file.is_file():',
          '                assert marker not in file.read_bytes(), "credential in Studio state"',
          `    wheel = Path(__file__).parent / 'dist' / ${JSON.stringify(path.basename(wheel))}`,
          '    shutil.copy(wheel, wheel_directory)',
          '    return wheel.name',
        ].join('\n')
      );
      await git(repository, 'add', '.');
      await git(repository, 'commit', '-qm', 'root build fixture');
      runtime.install = async (venv, requested, spec) => {
        expect(path.basename(requested)).toMatch(/^\.staging-source-/);
        await run(
          'python3',
          [
            '-B',
            '-m',
            'pip',
            'install',
            '--no-deps',
            '--no-index',
            '--no-build-isolation',
            '--no-compile',
            '--upgrade',
            '--target',
            venv.site,
            requested,
          ],
          { cwd: spec.cwd, env: spec.env }
        );
        return 0;
      };
      // Two of these changes build with a real pip. On CI's macos-15 the longest took 3 to 4 of the
      // 5 seconds 1000 polls leave, so give them more; the 60 seconds of the test still end a hang.
      const polls = 6000;
      const upgrade = async () => settle(await service.request(OWNER, { action: 'upgrade', name: 'demo-sub' }), polls);
      const checkOrigin = async (state: ExtensionOperation) => {
        expect(state, JSON.stringify(state)).toMatchObject({ phase: 'switched' });
        const layout = await locateLayout(root);
        const { record } = await readPointer(layout);
        if (!record) throw new Error('missing generation');
        const site = generationPaths(layout, record.generation, record.binding.pythonMinor).site;
        const direct = JSON.parse(
          await readFile(path.join(site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'), 'utf8')
        );
        const head = await git(repository, 'rev-parse', 'HEAD');
        expect(direct).toEqual({
          url: pathToFileURL(repository).href,
          vcs_info: { vcs: 'git', commit_id: head, requested_revision: 'main' },
        });
        expect(record.distributions['demo-sub'].origin).toMatchObject({
          url: request(undefined).source.url,
          commit: head,
        });
        expect(JSON.stringify(record)).not.toContain(sentinel);
      };
      await checkOrigin(await settle(await service.request(OWNER, request(undefined)), polls));
      expect((await upgrade()).phase).toBe('already_latest');
      await git(repository, 'commit', '--allow-empty', '-qm', 'move main without changing the version');
      await checkOrigin(await upgrade());
      expect((await upgrade()).phase).toBe('already_latest');
    }, 60_000);

    it('reinstalls an ordinary Git extension only for the newly resolved commit', async () => {
      const name = 'demo-sub';
      const oldWheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '1.0.0' });
      const newWheel = await writeWheel(path.join(scratch, 'wheels'), { name, version: '2.0.0' });
      const url = pathToFileURL(repository).href;
      let installingCommit = commit;
      let uninstalled = false;
      runtime.pip = async (spec) => {
        uninstalled = spec.args.slice(-3).join(' ') === 'uninstall --yes ' + name;
        return 0;
      };
      runtime.install = async (venv, target) => {
        expect(target).toBe('git+' + url + '@main');
        const old = installingCommit === commit;
        if (!old && !uninstalled) return 1;
        const version = old ? '1.0.0' : '2.0.0';
        await installWheel(venv, old ? oldWheel : newWheel);
        await writeFile(
          path.join(venv.site, `demo_sub-${version}.dist-info`, 'direct_url.json'),
          JSON.stringify({ url, vcs_info: { vcs: 'git', requested_revision: 'main', commit_id: installingCommit } })
        );
        return 0;
      };
      await settle(await service.request(OWNER, { action: 'install', source: { kind: 'git', url: url + '@main' } }));
      await writeFile(path.join(repository, 'next'), 'next commit');
      await git(repository, 'add', 'next');
      await git(repository, 'commit', '-qm', 'next commit');
      installingCommit = await git(repository, 'rev-parse', 'HEAD');
      const state = await settle(await service.request(OWNER, { action: 'upgrade', name }));
      expect(state).toMatchObject({ phase: 'switched' });
      expect((await listing()).extensions[0]).toMatchObject({ version: '2.0.0', origin: { commit: installingCommit } });
    });

    it.each([
      ['url', false],
      ['commit', false],
      ['url', true],
      ['commit', true],
    ] as const)('rejects a Git %s record mutation before fetching (private %s)', async (field, privateGit) => {
      if (privateGit) data(await save({ privateGit }));
      const name = 'demo-sub';
      const url = pathToFileURL(repository).href;
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name });
      runtime.install = async (venv, target) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify(
            privateGit
              ? { url: pathToFileURL(target).href, dir_info: {} }
              : { url, vcs_info: { vcs: 'git', commit_id: commit, requested_revision: 'main' } }
          )
        );
        return 0;
      };
      expect(
        (
          await settle(
            await service.request(OWNER, {
              action: 'install',
              source: { kind: 'git', url: url + '@main' },
            })
          )
        ).phase
      ).toBe('switched');
      const layout = await locateLayout(root);
      const { record } = await readPointer(layout);
      const origin = record?.distributions[name]?.origin;
      if (!record || origin?.kind !== 'git') throw new Error('missing fixture origin');
      origin[field] = field === 'url' ? 'git+https://other.invalid/repository.git@main' : 'a'.repeat(40);
      await writeFile(
        generationPaths(layout, record.generation, record.binding.pythonMinor).record,
        JSON.stringify(record)
      );
      const count = spawn.calls.length;
      await save({ proxy: PROXY, proxyAuthentication: true });
      const state = await settle(await service.request(OWNER, { action: 'upgrade', name }));
      expect(state).toMatchObject({ code: 'UPGRADE_SOURCE_MISMATCH' });
      expect(spawn.calls.slice(count).some((call) => call.command === 'git')).toBe(false);
    });

    it('refuses Git uninstall when the distribution shares a RECORD file', async () => {
      const name = 'demo-sub';
      const files = { 'shared-data.txt': 'both distributions use this' };
      const dependent = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-shared', files });
      const original = await writeWheel(path.join(scratch, 'wheels'), { name, files });
      expect(
        (
          await settle(
            await service.request(OWNER, {
              action: 'install',
              source: { kind: 'file', path: dependent },
            })
          )
        ).phase
      ).toBe('switched');
      const url = pathToFileURL(repository).href;
      runtime.install = async (venv) => {
        await installWheel(venv, original);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url, vcs_info: { vcs: 'git', requested_revision: 'main', commit_id: commit } })
        );
        return 0;
      };
      expect(
        (
          await settle(
            await service.request(OWNER, {
              action: 'install',
              source: { kind: 'git', url: url + '@main' },
            })
          )
        ).phase
      ).toBe('switched');
      await git(repository, 'commit', '--allow-empty', '-qm', 'move ref');
      const previous = await listing();
      const count = spawn.calls.length;
      const result = await settle(await service.request(OWNER, { action: 'upgrade', name }));
      expect(result).toMatchObject({ code: 'SHARED_DISTRIBUTION_FILES' });
      expect(spawn.calls.slice(count).some((call) => call.args.includes('uninstall'))).toBe(false);
      expect(await listing()).toEqual(previous);
    });

    it('checks an unchanged subdirectory ref before checkout and staging', async () => {
      const name = 'demo-sub';
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name });
      runtime.install = async (venv, target) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(target).href, dir_info: {} })
        );
        return 0;
      };
      expect((await settle(await service.request(OWNER, request('packages/demo')))).phase).toBe('switched');
      const count = spawn.calls.length;
      const previous = await listing();
      const state = await settle(await service.request(OWNER, { action: 'upgrade', name }));
      expect(state.phase).toBe('already_latest');
      expect(
        spawn.calls
          .slice(count)
          .some(
            (call) =>
              call.args.includes('checkout') ||
              call.args.includes('submodule') ||
              call.args.some((arg) => arg.includes('aelix-studio-copy-tree'))
          )
      ).toBe(false);
      expect(await listing()).toEqual(previous);
    });

    it('rejects an upgraded subdirectory that became a symlink', async () => {
      const name = 'demo-sub';
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name });
      runtime.install = async (venv, target) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(target).href, dir_info: {} })
        );
        return 0;
      };
      await settle(await service.request(OWNER, request('packages/demo')));
      const before = await listing();
      const subdirectory = path.join(repository, 'packages', 'demo');
      await rm(subdirectory, { recursive: true });
      await symlink(path.join(scratch, 'outside'), subdirectory);
      await git(repository, 'add', '-A');
      await git(repository, 'commit', '-qm', 'replace subdirectory with a link');
      const state = await settle(await service.request(OWNER, { action: 'upgrade', name }));
      expect(state).toMatchObject({ phase: 'failed', code: 'SUBDIRECTORY_INVALID' });
      expect(await listing()).toEqual(before);
    });

    it('refuses a recorded full Git SHA without contacting Git again', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-sub' });
      runtime.install = async (venv, target) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(target).href, dir_info: {} })
        );
        return 0;
      };
      const pinned = request('packages/demo');
      pinned.source.url = pinned.source.url.replace('@main', '@' + commit);
      expect(await settle(await service.request(OWNER, pinned))).toMatchObject({ phase: 'switched' });
      expect((await listing()).extensions[0]?.upgrade).toBe('pinned');
      const count = spawn.calls.length;
      const state = await settle(await service.request(OWNER, { action: 'upgrade', name: 'demo-sub' }));
      expect(state).toMatchObject({ code: 'PINNED' });
      expect(spawn.calls.slice(count).some((call) => call.command === 'git')).toBe(false);
    });

    it('hides credentials in what the installer printed, such as a submodule address Git repeats', async () => {
      runtime.nativeOutput =
        "fatal: clone of 'https://x-token:ghp_abcdef@git.example.com/o/sub.git' into submodule path failed\n";
      runtime.install = async () => 1;
      const url = 'git+https://git.invalid/owner/demo.git';
      const state = await settle(await service.request(OWNER, { action: 'install', source: { kind: 'git', url } }));
      expect(state).toMatchObject({ phase: 'failed', code: 'INSTALLER_FAILED' });
      expect(state.output).toContain("'https://***@git.example.com/o/sub.git'");
      expect(JSON.stringify(state)).not.toMatch(/ghp_abcdef|x-token/);
    });

    it('refuses a subdirectory that is a link in the checkout before the installer starts', async () => {
      runtime.install = async () => {
        throw new Error('the installer must not run');
      };
      const state = await settle(await service.request(OWNER, request('packages/escape')));
      expect(state).toMatchObject({
        phase: 'failed',
        code: 'SUBDIRECTORY_INVALID',
        detail: ['the subdirectory passes through a link'],
      });
      expect(installer()).toBeUndefined();
      expect(await readdir(path.join(root, 'generations'))).toEqual([]);
      expect(await readdir(path.join(root, 'artifacts'))).toEqual([]);
    });

    it('keeps the old generation when the installed distribution does not record the checked directory', async () => {
      const wheel = await writeWheel(path.join(scratch, 'wheels'), { name: 'demo-sub' });
      runtime.install = async (venv) => {
        await installWheel(venv, wheel);
        await writeFile(
          path.join(venv.site, 'demo_sub-0.1.0.dist-info', 'direct_url.json'),
          JSON.stringify({ url: pathToFileURL(path.join(scratch, 'outside')).href, dir_info: {} })
        );
        return 0;
      };
      expect(await settle(await service.request(OWNER, request('packages/demo')))).toMatchObject({
        phase: 'failed',
        code: 'REQUEST_MISMATCH',
      });
      expect((await listing()).current).toBeNull();
    });

    it.each([
      '../outside',
      '/etc',
      'packages/../..',
      'packages//demo',
      '.git',
      'packages\\demo',
      'C:/x',
      'packages/demo[extra]',
      '-option',
      '',
      7,
    ])('refuses the subdirectory %j before anything starts', async (subdirectory) => {
      expect(await service.request(OWNER, request(subdirectory))).toEqual({ ok: false, code: 'INVALID_INPUT' });
      expect(spawn.calls).toEqual([]);
    });
  });
});

it('checks the original operation deadline after reading and parsing the report', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'studio-index-report-'));
  const file = path.join(directory, 'resolution.json');
  try {
    await writeFile(file, '{"version":"1"}');
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(1).mockReturnValueOnce(1).mockReturnValue(90001);
    try {
      await expect(readResolutionReport(file, 80000)).rejects.toMatchObject({ code: 'TIMEOUT' });
    } finally {
      clock.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
