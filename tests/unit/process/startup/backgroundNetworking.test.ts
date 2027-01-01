import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Session, WebContents } from 'electron';
import {
  applyStudioRendererNetworkPolicy,
  configureBackgroundNetworking,
  isManagedStudioRendererSession,
  keepStudioInItsWindow,
  limitPagePermissions,
  prepareStudioRendererSession,
  protectStudioResources,
  refuseFiles,
  setStudioRenderersOffline,
} from '@/process/startup/backgroundNetworking';

describe('Chromium background network policy', () => {
  it('configures engine defaults before ready and retains the OS DNS policy after ready', () => {
    const appendSwitch = vi.fn();
    const configureHostResolver = vi.fn();
    const on = vi.fn();
    configureBackgroundNetworking({
      commandLine: { appendSwitch } as unknown as App['commandLine'],
      on,
      configureHostResolver,
    });
    expect(appendSwitch.mock.calls).toEqual([
      ['disable-background-networking'],
      ['disable-component-update'],
      ['disable-domain-reliability'],
    ]);
    expect(configureHostResolver).not.toHaveBeenCalled();
    on.mock.calls[0][1]();
    expect(configureHostResolver).toHaveBeenCalledWith({ enableBuiltInResolver: false, secureDnsMode: 'off' });
  });
  it('does not suppress an engine configuration failure', () => {
    expect(() =>
      configureBackgroundNetworking({
        commandLine: {
          appendSwitch: () => {
            throw new Error('engine unavailable');
          },
        } as unknown as App['commandLine'],
        on: vi.fn(),
        configureHostResolver: vi.fn(),
      })
    ).toThrow('engine unavailable');
  });
});

describe('permissions of pages in previews and in the in-app browser', () => {
  type Handlers = {
    request: Parameters<Session['setPermissionRequestHandler']>[0];
    check: Parameters<Session['setPermissionCheckHandler']>[0];
    device: Parameters<Session['setDevicePermissionHandler']>[0];
  };
  const contents = (type: string) => ({ getType: () => type }) as unknown as WebContents;
  const page = contents('webview');
  const studio = contents('window');
  const install = (isStudioWindow?: (contents: WebContents) => boolean): Handlers => {
    const installed = {} as Handlers;
    limitPagePermissions(
      {
        setPermissionRequestHandler: (handler) => (installed.request = handler),
        setPermissionCheckHandler: (handler) => (installed.check = handler),
        setDevicePermissionHandler: (handler) => (installed.device = handler),
      },
      isStudioWindow
    );
    return installed;
  };
  const handlers = install((from) => from === studio);
  const requested = (from: WebContents, permission: string, { request } = handlers): boolean => {
    let answer: boolean | undefined;
    request?.(from, permission as never, (allowed) => (answer = allowed), {} as never);
    if (answer === undefined) throw new Error('The request got no answer');
    return answer;
  };
  const checked = (from: WebContents | null, permission: string, { check } = handlers) =>
    check?.(from, permission as never, 'https://example.com', {} as never);

  it.each([
    'media',
    'geolocation',
    'notifications',
    'clipboard-read',
    'midi',
    'midiSysex',
    'idle-detection',
    'window-management',
    'display-capture',
    'openExternal',
    'hid',
    'serial',
    'usb',
    'unknown',
  ])('refuses %s to a page and leaves it to Studio', (permission) => {
    expect([requested(page, permission), checked(page, permission)]).toEqual([false, false]);
    expect([requested(studio, permission), checked(studio, permission)]).toEqual([true, true]);
  });

  it.each(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'storage-access', 'top-level-storage-access'])(
    'allows %s to a page',
    (permission) => {
      expect([requested(page, permission), checked(page, permission)]).toEqual([true, true]);
    }
  );

  it('treats every window but the one of Studio like a page, and in the in-app browser all', () => {
    const opened = contents('window');
    for (const permission of ['media', 'geolocation', 'notifications', 'display-capture']) {
      expect([requested(opened, permission), checked(opened, permission)]).toEqual([false, false]);
      const browser = install();
      expect([requested(studio, permission, browser), checked(studio, permission, browser)]).toEqual([false, false]);
    }
    expect([requested(opened, 'fullscreen'), checked(opened, 'fullscreen')]).toEqual([true, true]);
  });

  it('treats a frame without contents like a page', () => {
    expect(checked(null, 'media')).toBe(false);
    expect(checked(null, 'fullscreen')).toBe(true);
  });

  it('gives Studio nothing that it did not have without the handlers', () => {
    expect(checked(studio, 'deprecated-sync-clipboard-read')).toBe(false);
  });

  it('remembers no USB, serial or HID device', () => {
    expect(handlers.device?.({} as never)).toBe(false);
  });
});

describe('the own window of Studio', () => {
  const inBrowser: string[] = [];
  let open: Parameters<WebContents['setWindowOpenHandler']>[0] | undefined;
  let navigate: ((event: { url: string; preventDefault: () => void }) => void) | undefined;
  keepStudioInItsWindow(
    {
      setWindowOpenHandler: (handler: typeof open) => (open = handler),
      on: (_name: string, handler: typeof navigate) => (navigate = handler),
    } as unknown as WebContents,
    ['file:///Applications/Aelix%20Studio.app/index.html', 'http://localhost:5173'],
    async (url) => void inBrowser.push(url)
  );
  const leaves = (url: string): boolean => {
    const preventDefault = vi.fn();
    navigate?.({ url, preventDefault });
    return preventDefault.mock.calls.length === 0;
  };
  beforeEach(() => {
    inBrowser.length = 0;
  });

  it.each(['https://example.com/a', 'HTTP://example.com/', 'mailto:me@example.com'])(
    'opens %s outside instead of a window',
    (url) => {
      expect(open?.({ url } as never)).toEqual({ action: 'deny' });
      expect(inBrowser).toEqual([url]);
    }
  );

  it.each(['file:///Users/me/index.html', 'file://server/share/index.html', 'about:blank', 'data:text/html,a', ''])(
    'opens no window for "%s"',
    (url) => {
      expect(open?.({ url } as never)).toEqual({ action: 'deny' });
      expect(inBrowser).toEqual([]);
    }
  );

  it('stays at Studio, also when a link names no window', () => {
    expect(leaves('file:///Users/me/index.html')).toBe(false);
    expect(leaves('https://example.com/')).toBe(false);
    expect(inBrowser).toEqual(['https://example.com/']);
  });

  it('may load itself again', () => {
    expect(leaves('file:///Applications/Aelix%20Studio.app/index.html#/guid')).toBe(true);
    expect(leaves('http://localhost:5173/#/settings')).toBe(true);
    expect(inBrowser).toEqual([]);
  });
});

describe('addresses in the in-app browser', () => {
  type Listener = (request: { url: string }, reply: (answer: { cancel?: boolean }) => void) => void;
  let listener: Listener | undefined;
  refuseFiles({
    webRequest: { onBeforeRequest: (value: Listener) => (listener = value) },
  } as unknown as Pick<Session, 'webRequest'>);
  const isRefused = (url: string): boolean | undefined => {
    let answer: boolean | undefined;
    listener?.({ url }, ({ cancel }) => (answer = cancel));
    return answer;
  };

  it.each(['file:///Users/me/index.html', 'file://localhost/index.html'])('does not load %s', (url) => {
    expect(isRefused(url)).toBe(true);
  });

  it.each(['http://localhost:8000/', 'https://example.com/?next=file:///a', 'data:text/html,a', 'blob:null/1'])(
    'loads %s',
    (url) => {
      expect(isRefused(url)).toBe(false);
    }
  );
});

describe('Studio offline request policy', () => {
  it('blocks external document assets and the remote-image relay only while offline', () => {
    const onBeforeRequest = vi.fn();
    let offline = false;
    protectStudioResources(
      { webRequest: { onBeforeRequest } as unknown as Session['webRequest'] },
      () => offline,
      (url) =>
        url.origin === 'http://127.0.0.1:13400' &&
        ['/api/fs/fetch-remote-image', '/api/system/check-update'].includes(url.pathname)
    );
    const inspect = (url: string) => {
      const reply = vi.fn();
      onBeforeRequest.mock.calls[0][0]({ url }, reply);
      return Boolean(reply.mock.calls[0][0].cancel);
    };
    const external = [
      'https://example.test/font.woff2',
      'http://192.0.2.1/asset.css',
      'https://127.0.0.1.example.test/asset.css',
      'wss://example.test/socket',
      'file://example.test/share/image.jpg',
      'http://127.0.0.1:13400/api/fs/fetch-remote-image',
      'http://127.0.0.1:13400/api/system/check-update',
    ];
    expect(external.some(inspect)).toBe(false);
    offline = true;
    expect(external.every(inspect)).toBe(true);
    expect(
      [
        'http://localhost/sprite.svg',
        'http://127.0.0.2/sprite.svg',
        'http://[::1]/sprite.svg',
        'http://[::ffff:127.0.0.1]/sprite.svg',
        'ws://127.0.0.1:13400/ws',
        'http://127.0.0.1:13400/api/fs/content',
        'file:///fixtures/image.png',
        'data:image/png;base64,stuff',
      ].some(inspect)
    ).toBe(false);
  });
});

it('prepares a fresh offline settings partition and disconnects existing partitions on the live switch', async () => {
  const application = { once: vi.fn() } as unknown as Pick<App, 'once'>;
  const makeSession = () => ({
    webRequest: { onBeforeRequest: vi.fn() },
    setProxy: vi.fn().mockResolvedValue(undefined),
    closeAllConnections: vi.fn().mockResolvedValue(undefined),
  });
  const renderer = makeSession();
  const extension = makeSession();
  const fresh = makeSession();
  const detached = makeSession();
  const session = (fixture: ReturnType<typeof makeSession>) => fixture as unknown as Session;
  const contents = (fixture: ReturnType<typeof makeSession>, type = 'webview') => ({
    getType: () => type,
    session: session(fixture),
    setWebRTCIPHandlingPolicy: vi.fn(),
  });
  const existingMain = contents(renderer, 'window');
  const existingGuest = contents(extension);
  const explicitBrowser = contents(detached);
  const guests = () => [existingMain, existingGuest, explicitBrowser] as unknown as WebContents[];
  await prepareStudioRendererSession(application, session(renderer), () => false);
  await prepareStudioRendererSession(application, session(extension), () => false);
  expect(extension.setProxy).not.toHaveBeenCalled();
  applyStudioRendererNetworkPolicy(existingMain as unknown as WebContents);
  expect(existingMain.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('default');
  try {
    await setStudioRenderersOffline(application, true, guests);
    expect(extension.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:/),
    });
    expect(extension.closeAllConnections).toHaveBeenCalledOnce();
    expect(existingGuest.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('disable_non_proxied_udp');
    expect(explicitBrowser.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
    expect(existingMain.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('disable_non_proxied_udp');
    const freshMain = contents(renderer, 'window');
    applyStudioRendererNetworkPolicy(freshMain as unknown as WebContents);
    expect(freshMain.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('disable_non_proxied_udp');

    fresh.setProxy.mockRejectedValueOnce(new Error('proxy failure'));
    await expect(prepareStudioRendererSession(application, session(fresh), () => true)).rejects.toThrow(
      'proxy failure'
    );
    expect(isManagedStudioRendererSession(session(fresh))).toBe(false);
    await prepareStudioRendererSession(application, session(fresh), () => true);
    expect(isManagedStudioRendererSession(session(fresh))).toBe(true);
    expect(fresh.closeAllConnections).toHaveBeenCalledOnce();
    const firstGuest = contents(fresh);
    applyStudioRendererNetworkPolicy(firstGuest as unknown as WebContents);
    expect(firstGuest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  } finally {
    await setStudioRenderersOffline(application, false, guests);
    vi.mocked(application.once).mock.calls[0]?.[1]();
  }
  expect(extension.setProxy).toHaveBeenLastCalledWith({ mode: 'system' });
  expect(existingGuest.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('default');
  expect(existingMain.setWebRTCIPHandlingPolicy).toHaveBeenLastCalledWith('default');
});
