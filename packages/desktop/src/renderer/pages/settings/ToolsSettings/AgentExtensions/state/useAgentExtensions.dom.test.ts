/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExtensionEntry,
  ExtensionListing,
  StudioExtensionsReply,
  StudioExtensionsRequest,
  TerminalCliListing,
} from '@aionui/web-host';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetShownOperation } from './operation';
import { useAgentExtensions, type Asks } from './useAgentExtensions';

/** What both lists answer here: Studio's extensions, and the terminal's environments. */
const LISTS: Partial<ExtensionListing & TerminalCliListing> = {
  current: 'g1',
  previous: null,
  revision: 1,
  extensions: [],
  rollbackAvailable: false,
  environments: [],
};

afterEach(() => {
  resetShownOperation();
  delete window.__studioExtensions;
});

describe('flows of the screen', () => {
  it('sends only the newest of two changes asked for while the first still waited', async () => {
    const requests: StudioExtensionsRequest[] = [];
    window.__studioExtensions = {
      request: vi.fn(async (command: StudioExtensionsRequest): Promise<StudioExtensionsReply> => {
        requests.push(command);
        const data: unknown =
          command.action === 'get_settings'
            ? {
                settings: { onlineInstall: true, proxy: null, proxyAuthentication: false, privateGit: false },
                credentialMode: 'keychain',
                hasSavedCredentials: false,
                unreadable: false,
                onlineInstallLocked: false,
              }
            : command.action === 'install'
              ? { operationId: 'op-1', action: 'install', phase: 'switched' }
              : LISTS;
        return { ok: true, data, transport: 'insecure' } as unknown as StudioExtensionsReply;
      }),
    };
    const answers: ((yes: boolean) => void)[] = [];
    const asks: Asks = {
      confirmInsecure: () => new Promise<boolean>((resolve) => answers.push(resolve)),
      credentials: vi.fn(async () => undefined),
      confirmUnpin: vi.fn(async () => false),
      pinned: vi.fn(async () => false),
      failure: vi.fn(),
      installByName: vi.fn(),
      confirmTerminal: vi.fn(async () => false),
    };
    const { result } = renderHook(() => useAgentExtensions(asks, 'local'));
    await waitFor(() => expect(result.current.settings.data).toBeDefined());
    // Both carry a Git address with a password: secrets, asked about over this insecure channel.
    const first = { kind: 'git', url: 'https://ops:one@git.example/first.git' } as const;
    const second = { kind: 'git', url: 'https://ops:two@git.example/second.git' } as const;
    await act(async () => {
      void result.current.actions.install(first);
      await waitFor(() => expect(answers).toHaveLength(1));
      void result.current.actions.install(second);
    });
    // The user says yes to the first question: that change was replaced meanwhile.
    await act(async () => {
      answers[0](true);
      await waitFor(() => expect(answers).toHaveLength(2));
      answers[1](true);
    });
    await waitFor(() => expect(requests.filter((request) => request.action === 'install')).toHaveLength(1));
    expect(requests.filter((request) => request.action === 'install')).toEqual([
      { action: 'install', source: second, acknowledgeInsecureTransport: true },
    ]);
  });

  it('asks nothing of a screen that was left when an answer that would ask came', async () => {
    let release: (() => void) | undefined;
    window.__studioExtensions = {
      request: vi.fn(async (command: StudioExtensionsRequest): Promise<StudioExtensionsReply> => {
        if ((command.action as string) === 'upgrade') {
          await new Promise<void>((resolve) => (release = resolve));
          return { ok: false, code: 'PIN_UNKNOWN', transport: 'secure' } as unknown as StudioExtensionsReply;
        }
        const data: unknown =
          command.action === 'get_settings'
            ? {
                settings: { onlineInstall: true, proxy: null, proxyAuthentication: false, privateGit: false },
                credentialMode: 'keychain',
                hasSavedCredentials: false,
                unreadable: false,
                onlineInstallLocked: false,
              }
            : LISTS;
        return { ok: true, data, transport: 'secure' } as unknown as StudioExtensionsReply;
      }),
    };
    const asks: Asks = {
      confirmInsecure: vi.fn(async () => true),
      credentials: vi.fn(async () => undefined),
      confirmUnpin: vi.fn(async () => true),
      pinned: vi.fn(async () => false),
      failure: vi.fn(),
      installByName: vi.fn(),
      confirmTerminal: vi.fn(async () => false),
    };
    const { result, unmount } = renderHook(() => useAgentExtensions(asks, 'local'));
    await waitFor(() => expect(result.current.settings.data).toBeDefined());
    const entry = {
      name: 'legacy-one',
      distribution: 'legacy-one',
      version: '1.0.0',
      reference: 'legacy_one:setup',
      origin: { kind: 'index', indexUrl: 'https://pypi.org/simple' },
      status: 'ready',
      upgrade: 'available',
    } as unknown as ExtensionEntry;
    let upgrading: Promise<void> | undefined;
    act(() => {
      upgrading = result.current.actions.upgrade(entry);
    });
    await waitFor(() => expect(release).toBeDefined());
    unmount();
    release?.();
    await upgrading;
    // The question would go to a dialog no one can answer any more.
    expect(asks.confirmUnpin).not.toHaveBeenCalled();
  });

  it.each(['retryAfter', 'installReplacing'] as const)(
    'does nothing for a button of an operation no longer shown (%s): the operation shown stays',
    async (action) => {
      const requests: StudioExtensionsRequest[] = [];
      const phases = ['failed', 'switched'];
      const codes = ['PROXY_CREDENTIALS_REJECTED', undefined];
      let next = 0;
      window.__studioExtensions = {
        request: vi.fn(async (command: StudioExtensionsRequest): Promise<StudioExtensionsReply> => {
          requests.push(command);
          let data: unknown = LISTS;
          if (command.action === 'get_settings')
            data = {
              settings: { onlineInstall: true, proxy: null, proxyAuthentication: false, privateGit: false },
              credentialMode: 'keychain',
              hasSavedCredentials: false,
              unreadable: false,
              onlineInstallLocked: false,
            };
          if (command.action === 'install') {
            const at = next;
            next += 1;
            data = {
              operationId: `op-${at + 1}`,
              action: 'install',
              phase: phases[at],
              ...(codes[at] ? { code: codes[at] } : {}),
            };
          }
          return { ok: true, data, transport: 'secure' } as unknown as StudioExtensionsReply;
        }),
      };
      const asks: Asks = {
        confirmInsecure: vi.fn(async () => true),
        credentials: vi.fn(async () => undefined),
        confirmUnpin: vi.fn(async () => false),
        pinned: vi.fn(async () => false),
        failure: vi.fn(),
        installByName: vi.fn(),
        confirmTerminal: vi.fn(async () => false),
      };
      const { result } = renderHook(() => useAgentExtensions(asks, 'local'));
      await waitFor(() => expect(result.current.settings.data).toBeDefined());
      await act(async () => {
        await result.current.actions.install({ kind: 'index', name: 'first' });
      });
      expect(result.current.operation?.operationId).toBe('op-1');
      await act(async () => {
        await result.current.actions.install({ kind: 'index', name: 'second' });
      });
      expect(result.current.operation?.operationId).toBe('op-2');
      // The first operation's button, pressed late.
      await act(async () => {
        if (action === 'retryAfter') await result.current.actions.retryAfter('op-1', 'PROXY_CREDENTIALS_REJECTED');
        else await result.current.actions.installReplacing('op-1');
      });
      expect(result.current.operation?.operationId).toBe('op-2');
      expect(requests.filter((request) => request.action === 'install')).toHaveLength(2);
    }
  );
});
