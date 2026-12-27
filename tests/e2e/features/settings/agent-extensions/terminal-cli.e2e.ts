/**
 * Agent Extensions: terminal CLI changes (Studio #165, D04 stage 2)
 *
 * The main flow against a real terminal aelix: install a wheel into it, read which extensions
 * it turns on, turn the new one off and on, and remove it, all through the screen with a
 * confirmation each time. After each step the CLI itself is asked (`aelix extension list`,
 * its settings file) whether it really changed.
 *
 * It changes the terminal CLI it finds, so it runs only against a throwaway one: set
 * `E2E_TERMINAL_CLI_HOME` to the `home` of a scratch directory, which holds a uv tool aelix and
 * which the app then runs in, and `E2E_TERMINAL_CLI_WHEEL` to an extension wheel named
 * `aelix-proof-hello`. Without them it is skipped; with them, a screen that does not list that CLI
 * is a failure. With `AELIX_STUDIO_RUNTIME` too, a prepared runtime bundle, it then installs the
 * same extension from a subdirectory of a Git repository, which it makes on this machine: Studio
 * checks that out and builds it.
 * The confirmation texts and the screen opening without running anything are covered by the DOM
 * tests.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test as base, expect } from '../../../fixtures';
import { goToSettings, waitForSettle } from '../../../helpers/navigation';
import { takeScreenshot } from '../../../helpers/screenshots';

const scratchHome = process.env.E2E_TERMINAL_CLI_HOME;
const wheel = process.env.E2E_TERMINAL_CLI_WHEEL;

/** The app's scratch directory is that of the CLI, not a new one: the app's home is the `home` in it. */
const test = base.extend<object, { studioWorker: string }>({
  studioWorker: [
    async ({ studioWorker }, use) => {
      if (scratchHome && path.basename(scratchHome) !== 'home')
        throw new Error('E2E_TERMINAL_CLI_HOME is not the `home` of a scratch directory');
      await use(scratchHome ? path.dirname(scratchHome) : studioWorker);
    },
    { scope: 'worker' },
  ],
});

/** What the scratch CLI says, asked directly. */
const cliList = (): string => {
  const cli = path.join(scratchHome ?? '', '.local/share/uv/tools/aelix/bin/aelix');
  const run = spawnSync(cli, ['extension', 'list'], {
    env: { PATH: '/usr/bin:/bin', HOME: scratchHome },
    encoding: 'utf8',
  });
  return run.stdout;
};
const cliSettings = (): string => {
  try {
    return readFileSync(path.join(scratchHome ?? '', '.aelix/agent/settings.json'), 'utf8');
  } catch {
    return '';
  }
};

/** Make a repository in `root` whose `packages/hello` builds into that wheel and needs nothing from anywhere. */
const wheelRepository = (root: string, file: string): { url: string; commit: string } => {
  const project = path.join(root, 'packages', 'hello');
  mkdirSync(project, { recursive: true });
  copyFileSync(file, path.join(project, path.basename(file)));
  writeFileSync(
    path.join(project, 'pyproject.toml'),
    '[project]\nname = "aelix-proof-hello"\nversion = "1.0.0"\n\n' +
      '[build-system]\nrequires = []\nbuild-backend = "backend"\nbackend-path = ["."]\n'
  );
  writeFileSync(
    path.join(project, 'backend.py'),
    'import pathlib, shutil\n' +
      'def build_wheel(directory, config_settings=None, metadata_directory=None):\n' +
      "    wheel = next(pathlib.Path(__file__).parent.glob('*.whl'))\n" +
      '    shutil.copy(wheel, directory)\n' +
      '    return wheel.name\n'
  );
  const git = (...args: string[]): string => {
    const own = ['-c', 'user.name=Studio e2e', '-c', 'user.email=e2e@studio.invalid', '-C', root];
    const run = spawnSync('git', [...own, ...args], {
      env: { PATH: '/usr/bin:/bin', HOME: scratchHome },
      encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '--quiet', '--initial-branch=main');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'an extension in a subdirectory');
  return { url: `git+${pathToFileURL(root).href}@main`, commit: git('rev-parse', 'HEAD') };
};

test.describe('Agent Extensions: terminal CLI', () => {
  test.describe.configure({ timeout: 900_000 });
  test.skip(!scratchHome || !wheel, 'No throwaway terminal CLI (E2E_TERMINAL_CLI_HOME, E2E_TERMINAL_CLI_WHEEL)');

  test('TC-AEXT-04: install, check, turn off and on, and remove in the terminal CLI', async ({ page, electronApp }) => {
    await goToSettings(page, 'agentExtensions');
    await waitForSettle(page);
    const section = page.getByTestId('terminal-section');
    await expect(section).toBeVisible({ timeout: 15_000 });
    await section.locator('.arco-collapse-item-header').first().click();
    const environment = section
      .getByTestId('terminal-environment')
      .filter({ has: page.getByTestId('terminal-install') })
      .first();
    await expect(environment).toContainText('~/.local/share/uv/tools/aelix', { timeout: 60_000 });
    const confirm = page.locator('[data-testid="terminal-confirm"][data-open="true"]');
    const close = page.getByTestId('operation-close');
    const accept = async () => {
      await expect(confirm).toBeVisible();
      await confirm.locator('.arco-btn-primary, .arco-btn-status-danger').last().click();
    };

    // Install a wheel picked on the host.
    await electronApp.evaluate(({ dialog }, file) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = () => {
        dialog.showOpenDialog = original;
        return Promise.resolve({ canceled: false, filePaths: [file] });
      };
    }, wheel ?? '');
    await environment.getByTestId('terminal-install').click();
    const install = page.locator('.arco-modal').filter({ has: page.getByTestId('install-submit') });
    await install.locator('.arco-tabs-header-title').last().click();
    await page.getByTestId('install-pick-wheel').click();
    const submit = page.getByTestId('install-submit');
    await expect(submit).toBeEnabled();
    // A double click: the question opens under the pointer, and its second click must not answer it.
    const { x, y, width, height } = (await submit.boundingBox())!;
    await page.mouse.click(x + width / 2, y + height / 4);
    await expect(confirm).toBeVisible();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(1000);
    await expect(page.getByTestId('operation-view')).toHaveCount(0);
    await expect(confirm.getByTestId('terminal-confirm-location')).toHaveText('~/.local/share/uv/tools/aelix');
    await expect(confirm.getByTestId('terminal-confirm-runs')).toBeVisible();
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/01-confirm-install.png');
    await accept();
    await expect(page.getByTestId('terminal-result-done')).toBeVisible({ timeout: 300_000 });
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/02-installed.png');
    await close.click();
    expect(cliList()).toContain('aelix-proof-hello');

    // Read the state, then turn the new extension off.
    await environment.getByTestId('terminal-check-state').click();
    await expect(confirm.getByTestId('terminal-confirm-runs')).toBeVisible();
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/03-confirm-state.png');
    await accept();
    await expect(page.getByTestId('terminal-result-done')).toBeVisible({ timeout: 300_000 });
    await close.click();
    const row = environment.getByTestId('terminal-selection').filter({ hasText: 'aelix-proof-hello' });
    await expect(row).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/04-state.png');
    await row.getByTestId('terminal-selection-switch').click();
    await accept();
    await expect(page.getByTestId('terminal-result-done')).toBeVisible({ timeout: 300_000 });
    await close.click();
    expect(cliSettings()).toContain('-aelix-proof-hello');

    // On again.
    await row.getByTestId('terminal-selection-switch').click();
    await accept();
    await expect(page.getByTestId('terminal-result-done')).toBeVisible({ timeout: 300_000 });
    await close.click();
    expect(cliSettings()).not.toContain('-aelix-proof-hello');

    // Remove it.
    const remove = async () => {
      await environment
        .getByTestId('terminal-extension')
        .filter({ hasText: 'proof-hello' })
        .getByTestId('terminal-remove')
        .click();
      await accept();
      await expect(page.getByTestId('terminal-result-done')).toBeVisible({ timeout: 300_000 });
      await takeScreenshot(page, 'agent-extensions/tc-aext-04/05-removed.png');
      await close.click();
      expect(cliList()).not.toContain('aelix-proof-hello');
    };
    await remove();

    // From a subdirectory of a repository, which Studio checks out and builds first.
    if (!process.env.AELIX_STUDIO_RUNTIME) return;
    const { url, commit } = wheelRepository(test.info().outputPath('repository'), wheel ?? '');
    await environment.getByTestId('terminal-install').click();
    await page.getByTestId('install-git-tab').click();
    await page.getByTestId('install-git-url').fill(url);
    await page.getByTestId('install-subdirectory').fill('packages/hello');
    await page.getByTestId('install-submit').click();
    await expect(confirm).toContainText(`${url} (packages/hello)`);
    await page.waitForTimeout(500); // The dialog before this one is still leaving.
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/06-confirm-git.png');
    await accept();
    await expect(page.getByTestId('terminal-result-commit')).toContainText(commit, { timeout: 300_000 });
    await takeScreenshot(page, 'agent-extensions/tc-aext-04/07-installed-from-git.png');
    await close.click();
    expect(cliList()).toContain('aelix-proof-hello');
    await remove();
  });
});
