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
 * is a failure.
 * The confirmation texts and the screen opening without running anything are covered by the DOM
 * tests.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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
  });
});
