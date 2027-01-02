/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect, type MockInstance, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { JSDOM, VirtualConsole } from 'jsdom';
import React from 'react';

const writeRendererLogInvoke = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const host = vi.hoisted(() => ({
  getContentMetadata: vi.fn(),
  readContent: vi.fn(),
  getProject: vi.fn(),
  resolveRef: vi.fn(),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      getImageBase64: { invoke: vi.fn(() => Promise.resolve('')) },
      readFile: { invoke: vi.fn(() => Promise.resolve('')) },
      getContentMetadata: { invoke: host.getContentMetadata },
      readContent: { invoke: host.readContent },
    },
    project: { get: { invoke: host.getProject }, resolveRef: { invoke: host.resolveRef } },
    application: {
      writeRendererLog: { invoke: writeRendererLogInvoke },
    },
  },
}));

vi.mock('@/renderer/pages/conversation/Preview/components/editors/OfflineMonacoEditor', () => ({
  default: ({ value }: { value: string }) => <div data-testid='monaco-editor'>{value}</div>,
}));

vi.mock('@arco-design/web-react', () => ({
  Message: {
    useMessage: () => [{ info: vi.fn(), success: vi.fn(), error: vi.fn() }, null],
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

import HTMLViewer from '@/renderer/pages/conversation/Preview/components/viewers/HTMLViewer';
import { embedProjectFiles } from '@/renderer/pages/conversation/Preview/components/renderers/embedProjectFiles';
import HTMLRenderer from '@/renderer/pages/conversation/Preview/components/renderers/HTMLRenderer';
import WebviewHost from '@/renderer/components/media/WebviewHost';
import {
  resetCurrentProjectForTest,
  setCurrentProject,
} from '@/renderer/pages/conversation/explorer/currentProjectStore';

function createConsoleMessageEvent({
  level,
  line,
  message,
  sourceId,
}: {
  level: number;
  line: number;
  message: string;
  sourceId: string;
}): Event {
  const event = new Event('console-message');
  Object.defineProperties(event, {
    level: { value: level },
    line: { value: line },
    message: { value: message },
    sourceId: { value: sourceId },
  });
  return event;
}

describe('HTMLViewer', () => {
  it('renders iframe with HTML content', () => {
    const { container } = render(<HTMLViewer content='<h1>Test</h1>' />);
    const iframe = container.querySelector('iframe');
    expect(iframe).toBeInTheDocument();
  });

  it('hides toolbar when hideToolbar is true', () => {
    const { container } = render(<HTMLViewer content='<h1>Test</h1>' hideToolbar />);
    expect(container.querySelector('[class*="toolbar"]')).not.toBeInTheDocument();
  });

  it('accepts file_path prop', () => {
    const { container } = render(<HTMLViewer content='<h1>Test</h1>' file_path='/test/index.html' />);
    expect(container.querySelector('iframe')).toBeInTheDocument();
  });
});

it.each([
  ['a website has a background of its own', true],
  ['a page inside a screen of Studio shows the one around it', false],
])('%s', (_what, showNavBar) => {
  const { container } = render(<WebviewHost url='https://example.test/' showNavBar={showNavBar} />);
  const settings = container.querySelector('webview')?.getAttribute('webpreferences')?.split(', ');
  expect(settings?.includes('transparent=no')).toBe(showNavBar);
  expect(settings).toContain('nodeIntegration=no');
});

it('navigates with a URL retrieved from the webview instead of the console signal', async () => {
  const targetUrl = 'https://example.test/private-preview?grant=private-token';
  const { container } = render(<WebviewHost url='https://example.test/' />);
  const webview = container.querySelector('webview');
  const executeJavaScript = vi.fn().mockResolvedValue(targetUrl);
  Object.defineProperty(webview, 'executeJavaScript', { value: executeJavaScript });

  webview?.dispatchEvent(
    createConsoleMessageEvent({ level: 1, line: 0, message: '__WEBVIEW_HOST_NAVIGATE__:1', sourceId: 'private' })
  );

  expect(executeJavaScript).toHaveBeenCalledExactlyOnceWith('window.__aionuiTakeNavigationUrl?.(1)');
  await waitFor(() => expect(webview).toHaveAttribute('src', targetUrl));
});

it.each(['file:///Users/me/index.html', 'javascript:alert(1)'])('does not follow a page to %s', async (targetUrl) => {
  const { container } = render(<WebviewHost url='https://example.test/' />);
  const webview = container.querySelector('webview');
  const executeJavaScript = vi.fn().mockResolvedValue(targetUrl);
  Object.defineProperty(webview, 'executeJavaScript', { value: executeJavaScript });

  await act(async () => {
    webview?.dispatchEvent(
      createConsoleMessageEvent({ level: 1, line: 0, message: '__WEBVIEW_HOST_NAVIGATE__:1', sourceId: 'private' })
    );
  });

  expect(executeJavaScript).toHaveBeenCalledOnce();
  expect(webview).toHaveAttribute('src', 'https://example.test/');
});

it.each(['newer lookup', 'external URL', 'main-frame navigation'])(
  'ignores a lookup superseded by a %s',
  async (kind) => {
    const initialUrl = 'https://example.test/';
    const nextUrl = 'https://example.test/new';
    const onUrlChange = vi.fn();
    const { container, rerender } = render(<WebviewHost url={initialUrl} onUrlChange={onUrlChange} />);
    const webview = container.querySelector('webview')!;
    let resolveOld!: (url: string) => void;
    const old = new Promise<string>((resolve) => {
      resolveOld = resolve;
    });
    const lookup = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(nextUrl);
    Object.defineProperty(webview, 'executeJavaScript', { value: lookup });
    const signal = (id: number) =>
      createConsoleMessageEvent({ level: 1, line: 0, message: `__WEBVIEW_HOST_NAVIGATE__:${id}`, sourceId: 'private' });
    webview.dispatchEvent(signal(1));

    if (kind === 'newer lookup') {
      webview.dispatchEvent(signal(2));
      await waitFor(() => expect(webview).toHaveAttribute('src', nextUrl));
    } else if (kind === 'external URL') {
      rerender(<WebviewHost url={nextUrl} onUrlChange={onUrlChange} />);
      expect(webview).toHaveAttribute('src', nextUrl);
    } else {
      // A same-URL replacement does not change the webview element or its src.
      webview.dispatchEvent(Object.assign(new Event('did-start-navigation'), { isMainFrame: true, url: initialUrl }));
    }

    const oldUrl = 'https://example.test/stale';
    await act(async () => resolveOld(oldUrl));
    expect(webview).toHaveAttribute('src', kind === 'main-frame navigation' ? initialUrl : nextUrl);
    expect(onUrlChange).not.toHaveBeenCalledWith(oldUrl);
  }
);

describe('HTMLRenderer', () => {
  const electronAPI = {};

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
    vi.clearAllMocks();
  });

  it('shows a page without a background on white in the desktop app', () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronAPI });
    const { container } = render(<HTMLRenderer content='<h1>Page</h1>' />);
    const page = container.querySelector('webview');
    // The view is see-through by default. White behind it would flash before a dark page is there.
    expect(page?.getAttribute('webpreferences')).toContain('transparent=no');
    expect(page?.parentElement).not.toHaveClass('bg-white');
  });

  it('shows a page without a background on white in a browser', () => {
    const { container } = render(<HTMLRenderer content='<h1>Page</h1>' />);
    expect(container.querySelector('iframe')?.parentElement).toHaveClass('bg-white');
  });

  it('does not load an HTML file by its path in Electron', () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: electronAPI,
    });

    const { container } = render(
      <HTMLRenderer content='<h1>Page</h1><img src="a.png">' file_path='/workspace/financial-wechat-miniapp.html' />
    );

    const src = container.querySelector('webview')?.getAttribute('src') ?? '';
    expect(src).toMatch(/^data:text\/html/);
    expect(decodeURIComponent(src)).not.toContain('/workspace');
  });

  it('keeps dirty local HTML content in memory in Electron', () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: electronAPI,
    });

    const dirtyProps = {
      content: '<h1>Unsaved edit</h1>',
      file_path: '/workspace/index.html',
      isDirty: true,
    } as React.ComponentProps<typeof HTMLRenderer> & { isDirty: boolean };

    const { container } = render(<HTMLRenderer {...dirtyProps} />);

    const webview = container.querySelector('webview');
    expect(webview).toBeInTheDocument();
    expect(webview?.getAttribute('src')).toContain('data:text/html');
    expect(webview?.getAttribute('src')).toContain('Unsaved%20edit');
  });

  it('writes preview source selection to the renderer log bridge', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: electronAPI,
    });

    render(<HTMLRenderer content='<h1>Test</h1>' file_path='/workspace/financial-wechat-miniapp.html' />);

    await waitFor(() =>
      expect(writeRendererLogInvoke).toHaveBeenCalledWith({
        level: 'info',
        tag: 'HTMLRenderer',
        message: 'html_preview_source_selected',
        data: {
          hasFilePath: true,
          isDirty: false,
          contentLength: 13,
        },
      })
    );
  });

  it('writes only metadata for level 2 preview console warnings', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: electronAPI,
    });

    const { container } = render(<HTMLRenderer content='<h1>Test</h1>' file_path='/workspace/index.html' />);
    const webview = container.querySelector('webview');

    await waitFor(() => expect(writeRendererLogInvoke).toHaveBeenCalled());
    vi.clearAllMocks();

    const marker = 'C:\\workspace\\private-preview "body"';
    webview?.dispatchEvent(
      createConsoleMessageEvent({
        level: 2,
        line: 64,
        message: marker,
        sourceId: 'file:///private/workspace/index.html',
      })
    );

    await waitFor(() =>
      expect(writeRendererLogInvoke).toHaveBeenCalledWith({
        level: 'warn',
        tag: 'HTMLRenderer',
        message: 'html_preview_console_warning',
        data: {
          level: 2,
          line: 64,
          messageLength: marker.length,
        },
      })
    );
  });

  it('retrieves inspected HTML by numeric signal without logging the selected HTML', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronAPI });
    const onElementSelected = vi.fn();
    const { container } = render(<HTMLRenderer content='<p>Example</p>' onElementSelected={onElementSelected} />);
    const webview = container.querySelector('webview');
    const element = { html: '<img src="/workspace/private-image.png">', tag: 'img' };
    const executeJavaScript = vi.fn().mockResolvedValue(element);
    Object.defineProperty(webview, 'executeJavaScript', { value: executeJavaScript });

    webview?.dispatchEvent(
      createConsoleMessageEvent({ level: 1, line: 0, message: '__INSPECT_ELEMENT__1', sourceId: 'private' })
    );

    expect(executeJavaScript).toHaveBeenCalledExactlyOnceWith('window.__aionuiTakeInspectedElement?.(1)');
    await waitFor(() => expect(onElementSelected).toHaveBeenCalledExactlyOnceWith(element));
  });
});

describe('HTMLRenderer for a page from the file list', () => {
  type Request = { file: { kind: string; pe_id: string; relative_path: string }; encoding: 'utf8' | 'dataurl' };
  const types: Record<string, string> = {
    css: 'text/css',
    js: 'text/javascript',
    png: 'image/png',
    woff2: 'font/woff2',
  };
  let files: Record<string, string>;
  /** Links on the disk: the place in the project, and the path they really lead to. */
  let links: Record<string, string>;

  const toDataUrl = (type: string, text: string) =>
    `data:${type};base64,${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}`;
  /** What the browser would load from an address: text for a data URL, the address itself otherwise. */
  const load = (address: string | null | undefined): string => {
    const [, base64, body] = address?.match(/^data:[^,]*?(;base64)?,(.*)$/s) ?? [];
    if (body === undefined) return String(address);
    if (!base64) return decodeURIComponent(body);
    return new TextDecoder().decode(Uint8Array.from(atob(body), (char) => char.charCodeAt(0)));
  };
  const pageFile = (relative_path = 'index.html') => ({ kind: 'project', pe_id: 'peA', relative_path }) as const;
  const requested = () =>
    host.getContentMetadata.mock.calls.map(([request]) => (request as Request).file.relative_path);
  const shownIn = (container: HTMLElement): Document | undefined => {
    const src = container.querySelector('webview')?.getAttribute('src');
    return src ? new DOMParser().parseFromString(load(src), 'text/html') : undefined;
  };
  const show = async (html: string, relative_path?: string): Promise<Document> => {
    const { container } = render(<HTMLRenderer content={html} fileRef={pageFile(relative_path)} />);
    await waitFor(() => expect(container.querySelector('webview')).toBeInTheDocument(), { timeout: 8_000 });
    return shownIn(container)!;
  };

  let listeners: MockInstance;
  /** The page, once the component also listens to it. On a busy computer that is a moment after the page appears. */
  const listenedTo = async (container: HTMLElement): Promise<Element> => {
    await waitFor(
      () => {
        const webview = container.querySelector('webview');
        expect(webview).toBeInTheDocument();
        expect(listeners.mock.contexts.includes(webview)).toBe(true);
      },
      { timeout: 8_000 }
    );
    return container.querySelector('webview')!;
  };

  /** The script that writes a page which is too large for an address. */
  const writingOf = async (html: string): Promise<string> => {
    const { container } = render(<HTMLRenderer content={html} fileRef={pageFile()} />);
    const webview = await listenedTo(container);
    const executeJavaScript = vi.fn((_script: string) => Promise.resolve());
    Object.assign(webview, { executeJavaScript, getURL: () => 'data:text/html;charset=utf-8,' });
    webview.dispatchEvent(new Event('did-finish-load'));
    return executeJavaScript.mock.calls[0][0];
  };

  beforeEach(() => {
    listeners = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} });
    setCurrentProject('projectA');
    files = {};
    links = {};
    host.getProject.mockResolvedValue({
      explorer: {
        entries: [
          { pe_id: 'peB', display_path: '/elsewhere' },
          { pe_id: 'peA', display_path: '/project' },
        ],
      },
    });
    // Like the Host: a project file for a real path in the project, otherwise the path as it was.
    host.resolveRef.mockImplementation(async ({ file }: { file: { kind: 'local'; path: string } }) => {
      const path = links[file.path.replace('/project/', '')] ?? file.path;
      const relative_path = path.replace('/project/', '');
      return { file: path.startsWith('/project/') && relative_path in files ? pageFile(relative_path) : file };
    });
    const read = async ({ file }: Request): Promise<string> => {
      const text = file.pe_id === 'peA' ? files[file.relative_path] : undefined;
      if (text === undefined) throw new Error('FILE_NOT_FOUND');
      return text;
    };
    host.getContentMetadata.mockImplementation(async (request: Request) => ({ size: (await read(request)).length }));
    host.readContent.mockImplementation(async (request: Request) => {
      const extension = request.file.relative_path.split('.').pop() ?? '';
      const text = await read(request);
      return request.encoding === 'utf8' ? text : toDataUrl(types[extension] ?? 'application/octet-stream', text);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    listeners.mockRestore();
    vi.resetAllMocks();
    resetCurrentProjectForTest();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('shows the page with its own style, picture and script', async () => {
    files = { 'site/style.css': 'h1 { color: red }', 'site/img/logo.png': 'logo', 'site/app.js': 'start("한글 $&")' };
    const page = await show(
      '<!doctype html><link rel="stylesheet" href="style.css"><img src="img/logo.png"><script src="./app.js"></script>',
      'site/index.html'
    );

    expect(load(page.querySelector('link')?.getAttribute('href'))).toBe('h1 { color: red }');
    expect(load(page.querySelector('img')?.getAttribute('src'))).toBe('logo');
    expect(load(page.querySelector('script[src]')?.getAttribute('src'))).toBe('start("한글 $&")');
  });

  it('keeps the standards mode of the page and when its files apply', async () => {
    files = { 'print.css': 'p {}', 'app.js': 'start()' };
    const page = await show(
      '<!doctype html><head><link rel="stylesheet" href="print.css" media="print"><script defer src="app.js"></script></head>'
    );

    expect(page.compatMode).toBe('CSS1Compat');
    expect(page.querySelector('link')?.media).toBe('print');
    expect(page.querySelector('script[src]')?.hasAttribute('defer')).toBe(true);
  });

  it('finds files in a folder above the page and by names with spaces and Hangul', async () => {
    files = { '공용/기본 모양.css': 'p {}', '사이트/그림/한 장.png': 'picture' };
    const page = await show(
      '<link rel="stylesheet" href="../공용/기본 모양.css"><img src="%EA%B7%B8%EB%A6%BC/%ED%95%9C%20%EC%9E%A5.png?v=2">',
      '사이트/첫 페이지.html'
    );

    expect(load(page.querySelector('link')?.getAttribute('href'))).toBe('p {}');
    expect(load(page.querySelector('img')?.getAttribute('src'))).toBe('picture');
  });

  it.each(['../secret.png', '%2e%2e/secret.png', '/etc/secret.png', 'file:///etc/secret.png'])(
    'does not ask for %s outside the project folder',
    async (address) => {
      const page = await show(`<h1>Page</h1><img src="${address}"><p style="background: url('${address}')">Text</p>`);

      expect(page.querySelector('img')?.getAttribute('src')).toBe(address);
      expect(page.querySelector('h1')?.textContent).toBe('Page');
      expect(host.resolveRef).not.toHaveBeenCalled();
      expect(host.readContent).not.toHaveBeenCalled();
    }
  );

  it('does not follow a link out of the project folder or to another kind of file', async () => {
    files = { '.env': 'TOKEN=1', 'real.png': 'picture' };
    links = { 'app.js': '/home/user/.ssh/id_rsa', 'style.css': '/project/.env', 'logo.png': '/project/real.png' };
    const page = await show(
      '<script src="app.js"></script><link rel="stylesheet" href="style.css"><img src="logo.png">'
    );

    expect(page.querySelector('script[src]')?.getAttribute('src')).toBe('app.js');
    expect(page.querySelector('link')?.getAttribute('href')).toBe('style.css');
    expect(load(page.querySelector('img')?.getAttribute('src'))).toBe('picture');
    expect(host.readContent).toHaveBeenCalledExactlyOnceWith({ file: pageFile('real.png'), encoding: 'dataurl' });
  });

  it('does not hand the scripts of a page a file that is no picture, style or script', async () => {
    files = { '.env': 'TOKEN=1', 'notes.txt': 'private', id_rsa: 'key' };
    await show('<img src=".env"><script src="notes.txt"></script><link rel="stylesheet" href="id_rsa">');

    expect(host.readContent).not.toHaveBeenCalled();
  });

  it('shows pictures and fonts that styles refer to, wherever the style is', async () => {
    files = {
      'css/main.css': '@import "base.css"; body { background: url(../img/sky.png) }',
      'css/base.css': '@font-face { src: url("../fonts/text.woff2") }',
      'img/sky.png': 'sky',
      'fonts/text.woff2': 'font',
    };
    const page = await show(
      `<link rel="stylesheet" href="css/main.css"><style>h1 { background: url('img/sky.png') }</style><p style="background: url(img/sky.png)">`
    );
    const addressIn = (css: string | null | undefined, index = 0) => {
      const [, ...groups] = [...(css ?? '').matchAll(/url\((?:"(.*?)"|'(.*?)'|(.*?))\)/g)][index] ?? [];
      return groups.find(Boolean);
    };

    const main = load(page.querySelector('link')?.getAttribute('href'));
    expect(load(addressIn(main, 1))).toBe('sky');
    expect(load(addressIn(load(addressIn(main))))).toBe('font');
    expect(load(addressIn(page.querySelector('style')?.textContent))).toBe('sky');
    expect(load(addressIn(page.querySelector('p')?.getAttribute('style')))).toBe('sky');
  });

  it('starts from the base address that the page declares', async () => {
    files = { 'site/style.css': 'wrong', 'site/assets/style.css': 'right', 'site/assets/img/a.png': 'picture' };
    const page = await show(
      '<base href="assets/"><link rel="stylesheet" href="style.css"><p style="background: url(img/a.png)">',
      'site/index.html'
    );

    expect(load(page.querySelector('link')?.getAttribute('href'))).toBe('right');
    expect(page.querySelector('p')?.getAttribute('style')).toContain('data:image/png');
  });

  it.each(['https://example.com/', '/', '../../'])('uses no project files for a page based on %s', async (base) => {
    files = { 'style.css': 'wrong', 'site/style.css': 'wrong' };
    const html = `<base href="${base}"><link rel="stylesheet" href="style.css">`;
    const page = await show(html, 'site/index.html');

    expect(page.querySelector('link')?.getAttribute('href')).toBe('style.css');
    expect(host.readContent).not.toHaveBeenCalled();
  });

  it('lets a page with a content policy use its own files', async () => {
    files = { 'style.css': 'p {}' };
    const page = await show(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self' https:"><link rel="stylesheet" href="style.css" integrity="sha256-x">`
    );

    expect(page.querySelector('meta')?.getAttribute('content')).toBe(
      "default-src 'none'; style-src 'self' data:; img-src 'self' data: https:"
    );
    expect(page.querySelector('link')?.hasAttribute('integrity')).toBe(false);
  });

  it('reads and encodes no further than the depth limit of a long chain of styles', async () => {
    const sheets = Array.from({ length: 150 }, (_, i) => [`${i}.css`, `@import "${i + 1}.css"; .level-${i} {}`]);
    files = Object.fromEntries(sheets);
    const page = await show('<link rel="stylesheet" href="0.css">');

    let levels = 0;
    let css = load(page.querySelector('link')?.getAttribute('href'));
    for (; css.includes('data:text/css'); levels++) css = load(/url\("(.*?)"\)/.exec(css)?.[1]);
    expect(css).toBe('@import "9.css"; .level-8 {}');
    expect(levels).toBe(8);
    expect(requested()).toHaveLength(9);
  });

  it('stays small when many styles all import each other', async () => {
    const all = Array.from({ length: 40 }, (_, i) => `@import "${i}.css";`).join('');
    files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.css`, `${all} .own-${i} {}`]));
    const written = await writingOf('<link rel="stylesheet" href="0.css"><h1>Page</h1>');

    expect(written).toContain('.own-0%20%7B%7D');
    expect(written.length).toBeLessThan(68 * 1024 * 1024);
    expect(requested()).toHaveLength(40);
  });

  it('counts a picture every time the page shows it', async () => {
    files = { 'a.png': 'photo', 'style.css': 'p {}' };
    host.readContent.mockImplementation(async ({ file, encoding }: Request) =>
      encoding === 'utf8' ? files[file.relative_path] : `data:image/png;base64,${'A'.repeat(36 * 1024 * 1024)}`
    );
    const written = await writingOf(`${'<img src="a.png">'.repeat(3)}<link rel="stylesheet" href="style.css">`);

    expect(written.split('data:image/png').length - 1).toBe(1);
    expect(written.split('src=\\"a.png').length - 1).toBe(2);
    expect(written).toContain('data:text/css');
  });

  it('asks for a few files at a time and for a limited number', async () => {
    const names = Array.from({ length: 1200 }, (_, i) => `${i}.png`);
    files = Object.fromEntries(names.map((name) => [name, name]));
    let open = 0;
    let most = 0;
    const resolve = host.resolveRef.getMockImplementation()!;
    host.resolveRef.mockImplementation(async (request) => {
      most = Math.max(most, ++open);
      // Not a timer: the shortest one takes about 16 ms on Windows, which adds up to seconds here.
      await new Promise((done) => setImmediate(done));
      open--;
      return resolve(request);
    });
    const page = await show(names.map((name) => `<img src="${name}">`).join(''));

    expect(most).toBeLessThanOrEqual(4);
    expect(page.querySelectorAll('img[src^="data:"]')).toHaveLength(1000);
  });

  it('comes to an end when styles import each other', async () => {
    files = { 'a.css': '@import "b.css"; p { color: red }', 'b.css': '@import url(a.css);' };
    const page = await show('<link rel="stylesheet" href="a.css">');

    expect(load(page.querySelector('link')?.getAttribute('href'))).toContain('p { color: red }');
  });

  it('uses the plain picture instead of alternatives the page could not load', async () => {
    files = { 'a.png': 'plain' };
    const page = await show(
      '<picture><source srcset="wide.webp 2x"><img src="a.png" srcset="a.png 1x, a@2x.png 2x"></picture><img srcset="a.png 1x">'
    );

    expect(page.querySelector('source')).toBeNull();
    expect(page.querySelector('img[srcset]')).toBeNull();
    expect([...page.querySelectorAll('img')].map((img) => load(img.getAttribute('src')))).toEqual(['plain', 'plain']);
  });

  it('still shows the page when one of its files is missing', async () => {
    files = { 'style.css': 'p {}' };
    const page = await show('<link rel="stylesheet" href="style.css"><img src="gone.png"><h1>Page</h1>');

    expect(load(page.querySelector('link')?.getAttribute('href'))).toBe('p {}');
    expect(page.querySelector('img')?.getAttribute('src')).toBe('gone.png');
  });

  it('does without a file that is too large instead of the whole page', async () => {
    files = { 'style.css': 'p {}', 'huge.png': 'huge' };
    host.getContentMetadata.mockImplementation(async ({ file }: Request) => ({
      size: file.relative_path === 'huge.png' ? 60 * 1024 * 1024 : 4,
    }));
    const page = await show('<img src="huge.png"><link rel="stylesheet" href="style.css">');

    expect(load(page.querySelector('link')?.getAttribute('href'))).toBe('p {}');
    expect(host.readContent).toHaveBeenCalledExactlyOnceWith({ file: pageFile('style.css'), encoding: 'utf8' });
  });

  it('does not wait forever for a file that cannot be read', async () => {
    vi.useFakeTimers();
    files = { 'style.css': 'p {}' };
    host.readContent.mockReturnValue(new Promise(() => {}));
    const { container } = render(
      <HTMLRenderer content='<h1>Page</h1><link rel="stylesheet" href="style.css">' fileRef={pageFile()} />
    );

    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(shownIn(container)).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(shownIn(container)?.querySelector('h1')?.textContent).toBe('Page');
  });

  it('shows what it has when the time is up, and asks for nothing more', async () => {
    vi.useFakeTimers();
    files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`${i}.png`, 'picture']));
    const read = host.readContent.getMockImplementation()!;
    host.readContent.mockImplementation(async (request: Request) => {
      await new Promise((done) => setTimeout(done, 3_000));
      return read(request);
    });
    const { container } = render(
      <HTMLRenderer
        content={Object.keys(files)
          .map((name) => `<img src="${name}">`)
          .join('')}
        fileRef={pageFile()}
      />
    );
    await act(() => vi.advanceTimersByTimeAsync(10_100));
    expect(shownIn(container)?.querySelectorAll('img[src^="data:"]')).toHaveLength(12);

    const { length } = host.resolveRef.mock.calls;
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(host.resolveRef.mock.calls).toHaveLength(length);
  });

  describe('the script that runs before those of the page', () => {
    /** Run a page the way the preview does: with scripts, and without an address of its own. */
    const run = async (html: string, url?: string) => {
      const { html: page } = await embedProjectFiles(html, pageFile(), 'projectA', new AbortController().signal);
      const errors: unknown[] = [];
      const virtualConsole = new VirtualConsole();
      virtualConsole.on('jsdomError', (error) => errors.push(error));
      const { window: opened } = new JSDOM(page, { runScripts: 'dangerously', virtualConsole, url });
      const scrolledTo: string[] = [];
      opened.Element.prototype.scrollIntoView = function (this: Element) {
        scrolledTo.push(this.id || this.localName);
      };
      return { document: opened.document, location: opened.location, errors, scrolledTo };
    };

    describe('when something on the page leads elsewhere', () => {
      /** Press `#go`: whether the page was made to stay. It has an address here, as in the WebUI. */
      const press = async (body: string, times = 1) => {
        const { document: page } = await run(body, 'https://studio.example/');
        const events: Event[] = [];
        for (const type of ['click', 'submit']) page.addEventListener(type, (event) => events.push(event), true);
        for (let time = 0; time < times; time++) {
          page
            .getElementById('go')
            ?.dispatchEvent(new page.defaultView!.MouseEvent('click', { bubbles: true, cancelable: true }));
        }
        return { stays: events.some((event) => event.defaultPrevented), title: page.title };
      };

      it.each([
        ['a link', '<a href="other.html"><b id="go">x</b></a>'],
        ['a link into another folder', '<a id="go" href="../site/other.html#part">x</a>'],
        ['a link from the root', '<a id="go" href="/other.html">x</a>'],
        ['a link with only a query', '<a id="go" href="?page=2">x</a>'],
        ['an empty link', '<a id="go" href="">x</a>'],
        ['a link for a new tab', '<a id="go" href="other.html" target="_blank">x</a>'],
        ['a link in an image map', '<map name="m"><area id="go" href="other.html"></map>'],
        ['a link in a drawing', '<svg><a href="other.html"><text id="go">x</text></a></svg>'],
        ['an older link in a drawing', '<svg><a xlink:href="other.html"><text id="go">x</text></a></svg>'],
        ['a link below a folder of the project', '<base href="site/"><a id="go" href="other.html">x</a>'],
        ['a form', '<form action="result.html"><button id="go">x</button></form>'],
        ['a button', '<form action="https://example.com/"><button id="go" formaction="a.html">x</button></form>'],
      ])('stays for %s to another page of the project', async (_what, body) => {
        expect(await press(body)).toMatchObject({ stays: true });
      });

      it.each([
        ['a website', '<a id="go" href="https://example.com/">x</a>'],
        ['a website that is named without its scheme', '<a id="go" href="//example.com/">x</a>'],
        [
          'a page of the website that the page starts from',
          '<base href="https://example.com/"><a id="go" href="a">x</a>',
        ],
        ['a mail address', '<a id="go" href="mailto:me@example.com">x</a>'],
        ['a form for a website', '<form action="https://example.com/"><button id="go">x</button></form>'],
        ['a form that only the page itself reads', '<form><button id="go">x</button></form>'],
        ['a form that closes a dialog', '<form method="dialog" action="a"><button id="go">x</button></form>'],
        ['a button that closes a dialog', '<form action="a"><button id="go" formmethod="dialog">x</button></form>'],
      ])('leaves %s alone', async (_what, body) => {
        expect(await press(body)).toMatchObject({ stays: false });
      });

      it.each([
        ['has an Element of its own', 'class Element {}'],
        ['has no addEventListener any more', 'window.addEventListener = undefined;'],
        [
          'presses something else during the click',
          "addEventListener('click', () => document.body.click(), { once: true });",
        ],
      ])('stays although the page %s', async (_what, script) => {
        const { stays } = await press(`<body><script>${script}</script><a id="go" href="other.html">x</a></body>`);
        expect(stays).toBe(true);
      });

      it('adds nothing with each click, also when the page wraps its listeners', async () => {
        const body = `<body><a id="go" href="other.html">x</a><script>
          const add = window.addEventListener;
          window.addEventListener = (type, listener, options) => {
            document.title += 'added ';
            add.call(window, type, (event) => listener(event), options);
          };
        </script></body>`;
        expect(await press(body, 3)).toEqual({ stays: true, title: '' });
      });

      it('leaves events of the page alone that have the same name', async () => {
        const { document: page, errors } = await run(`<body><x-form action="save"></x-form><script>
          const send = (target) => target.dispatchEvent(new CustomEvent('submit', { bubbles: true, cancelable: true }));
          document.title = [document.querySelector('x-form'), document, window].map(send).join();
        </script></body>`);
        expect([page.title, errors]).toEqual(['true,true,true', []]);
      });

      it.each([
        ['document', 'click', '<a id="go" href="other.html">x</a>'],
        ['window', 'click', '<a id="go" href="other.html">x</a>'],
        ['window', 'click', '<a id="go" href="#other">x</a>'],
        ['window', 'submit', '<form action="other.html"><button id="go">x</button></form>'],
      ])('comes after the page, which may listen on %s for a %s and do it itself', async (target, type, body) => {
        const script = `var matches = 0; ${target}.addEventListener('${type}', (event) => {
          if (!event.defaultPrevented) { event.preventDefault(); document.title = 'other'; }
        });`;
        expect(await press(`<body>${body}<script>${script}</script></body>`)).toEqual({ stays: true, title: 'other' });
      });
    });

    it('lets a page remember things while it is open', async () => {
      const { document: page, errors } = await run(`<body><script>
        const theme = localStorage.getItem('theme') ?? 'light';
        localStorage.setItem('count', 1); localStorage.theme = 'dark'; sessionStorage.setItem('gone', 'x'); sessionStorage.clear();
        localStorage.setItem('old', 'x'); localStorage.removeItem('old');
        document.cookie = 'seen=1';
        document.body.textContent = JSON.stringify([theme, localStorage.getItem('count'), localStorage.getItem('theme'), 'theme' in localStorage,
          localStorage.length, localStorage.key(0), localStorage.getItem('old'), localStorage.getItem('constructor'), sessionStorage.length, document.cookie]);
      </script></body>`);

      expect(errors).toEqual([]);
      expect(JSON.parse(page.body.textContent)).toEqual([
        'light',
        '1',
        'dark',
        true,
        2,
        'count',
        null,
        null,
        0,
        'seen=1',
      ]);
    });

    it('stores text like a browser does, with the helpers that a page adds', async () => {
      const { document: page, errors } = await run(`<body><script>
        Storage.prototype.setObject = function (key, value) { this.setItem(key, JSON.stringify(value)); };
        localStorage.dark = true; localStorage.setObject('user', { name: 'Kim' });
        document.body.textContent = JSON.stringify([localStorage.dark === 'true', localStorage.getItem('user'),
          localStorage instanceof Storage, Object.keys(localStorage)]);
      </script></body>`);

      expect(errors).toEqual([]);
      expect(JSON.parse(page.body.textContent)).toEqual([true, '{"name":"Kim"}', true, ['dark', 'user']]);
    });

    it.each([
      ['an address that it may add to', 'https://example.com/'],
      ['one that only a link may change', undefined],
    ])('lets a page with %s switch its views by it', async (_kind, url) => {
      const { document: page, location } = await run(
        `<a href="#/settings">Settings</a><h1></h1><script>
          let changes = 0;
          const show = () => { document.querySelector('h1').textContent = (location.hash || '#/home') + ' ' + changes++; };
          window.addEventListener('hashchange', show); show();
        </script>`,
        url
      );
      expect(page.querySelector('h1')?.textContent).toBe('#/home 0');

      page.querySelector('a')?.click();
      await waitFor(() => expect(page.querySelector('h1')?.textContent).toBe('#/settings 1'));
      page.querySelector('a')?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(page.querySelector('h1')?.textContent).toBe('#/settings 1');
      expect(location.hash).toBe('#/settings');
    });

    it('switches the view at once in a page that has a history of its own', async () => {
      const { document: page } = await run(
        `<a href="#/two">x</a><script>
          let history = [];
          window.addEventListener('hashchange', () => { history.push(location.hash); document.title = history.join(); });
        </script>`,
        'https://example.com/'
      );
      page.querySelector('a')?.click();
      expect(page.title).toBe('#/two');
    });

    it('comes before the content policy of the page, which would refuse it', async () => {
      const page = await show(
        `<title>Page</title><meta http-equiv="Content-Security-Policy" content="script-src 'self'">`
      );

      expect(page.head.firstElementChild?.localName).toBe('script');
    });

    it('keeps out of the way of names and elements in the page', async () => {
      const { document: page, errors } = await run(
        '<script>class PageStorage {} const define = 1, find = 2; document.title = String(document.scripts.length)</script>'
      );

      expect(errors).toEqual([]);
      expect(page.title).toBe('1');
    });

    it.each([
      ['#about', 'about'],
      ['#소개', '소개'],
      ['#%EC%86%8C%EA%B0%9C', '소개'],
      ['#100%', '100%'],
      ['#', 'html'],
      ['#top', 'html'],
    ])('scrolls to the place of the link %s', async (href, place) => {
      const { document: page, scrolledTo } = await run(
        `<a href="${href}"><b>Go</b></a><h2 id="about"></h2><h2 id="소개"></h2><h2 id="100%"></h2>`
      );
      page.querySelector('b')?.click();

      expect(scrolledTo).toEqual([place]);
    });

    it('leaves a link alone that the page handles itself, or that leads elsewhere', async () => {
      const { document: page, scrolledTo } =
        await run(`<a id="own" href="#about">Own</a><a id="missing" href="#/route">Route</a>
        <h2 id="about"></h2><script>document.addEventListener('click', (event) => event.target.id === 'own' && event.preventDefault())</script>`);
      page.getElementById('own')?.click();
      page.getElementById('missing')?.click();

      expect(scrolledTo).toEqual([]);
    });
  });

  it('does not put a page together that is no longer shown', async () => {
    files = { 'a.css': 'p {}', 'b.css': 'p {}' };
    const html = '<link rel="stylesheet" href="a.css"><link rel="stylesheet" href="b.css">';
    const outdated = new AbortController();
    host.readContent.mockImplementation(async () => {
      outdated.abort();
      return 'p {}';
    });

    expect((await embedProjectFiles(html, pageFile(), 'projectA', outdated.signal)).html).toBe(html);
  });

  it('stops reading for a page that is no longer shown', async () => {
    files = { 'a.css': '@import "b.css";', 'b.css': 'p {}' };
    let answer!: (css: string) => void;
    host.readContent.mockReturnValueOnce(new Promise<string>((resolve) => (answer = resolve)));
    const { unmount } = render(<HTMLRenderer content='<link rel="stylesheet" href="a.css">' fileRef={pageFile()} />);
    await waitFor(() => expect(host.readContent).toHaveBeenCalledOnce());

    unmount();
    await act(async () => answer(files['a.css']));
    expect(requested()).toEqual(['a.css']);
  });

  it('adds nothing but its own script to a page that needs no other file', async () => {
    const page = await show('<title>Alone</title><h1>Alone</h1>\n<img src="https://example.com/a.png">');

    expect(page.head.querySelectorAll('script')).toHaveLength(1);
    page.head.querySelector('script')?.remove();
    expect(page.head.innerHTML).toBe('<title>Alone</title>');
    expect(page.body.innerHTML).toBe('<h1>Alone</h1>\n<img src="https://example.com/a.png">');
  });

  it('shows unsaved edits together with the files, and the earlier page until then', async () => {
    files = { 'style.css': 'p {}' };
    const html = (title: string) => `<link rel="stylesheet" href="style.css"><h1>${title}</h1>`;
    const file = pageFile();
    const { container, rerender } = render(<HTMLRenderer content={html('Saved')} fileRef={file} />);
    await waitFor(() => expect(shownIn(container)).toBeDefined());

    rerender(<HTMLRenderer content={html('Edited')} fileRef={file} isDirty />);
    expect(shownIn(container)?.querySelector('h1')?.textContent).toBe('Saved');

    await waitFor(() => expect(shownIn(container)?.querySelector('h1')?.textContent).toBe('Edited'));
    expect(load(shownIn(container)?.querySelector('link')?.getAttribute('href'))).toBe('p {}');
  });

  it('shows a page that grew a little at once instead of typing it out', async () => {
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    );
    const { container, rerender } = render(<HTMLRenderer content='<h1>One</h1>' fileRef={pageFile()} />);
    await waitFor(() => expect(shownIn(container)).toBeDefined());

    const grown = `<h1>One</h1><p>${'more '.repeat(150)}</p><h2>End</h2>`;
    rerender(<HTMLRenderer content={grown} fileRef={pageFile()} />);
    await waitFor(() => expect(shownIn(container)?.querySelector('h2')?.textContent).toBe('End'));
  });

  it('gives the chat a selected element as it stands in the source', async () => {
    files = { 'img/logo.png': 'logo', 'img/sky.png': 'sky', 'css/main.css': 'p { background: url(../img/sky.png) }' };
    const section = `<section style="background: url(img/sky.png)"><img src="img/logo.png"></section>`;
    const onElementSelected = vi.fn();
    const { container } = render(
      <HTMLRenderer
        content={`<link rel="stylesheet" href="css/main.css">${section}`}
        fileRef={pageFile()}
        onElementSelected={onElementSelected}
      />
    );
    const webview = await listenedTo(container);
    const html = shownIn(container)!.querySelector('section')!.outerHTML;
    expect(html).not.toBe(section);

    Object.defineProperty(webview, 'executeJavaScript', { value: vi.fn().mockResolvedValue({ html, tag: 'section' }) });
    webview.dispatchEvent(
      createConsoleMessageEvent({ level: 1, line: 0, message: '__INSPECT_ELEMENT__1', sourceId: 'private' })
    );

    await waitFor(() => expect(onElementSelected).toHaveBeenCalledExactlyOnceWith({ html: section, tag: 'section' }));
  });

  it('keeps the page while the current project is not known for a moment', async () => {
    files = { 'style.css': 'p {}' };
    const { container } = render(
      <HTMLRenderer content='<link rel="stylesheet" href="style.css">' fileRef={pageFile()} />
    );
    await waitFor(() => expect(container.querySelector('webview')).toBeInTheDocument());
    const webview = container.querySelector('webview');

    act(() => setCurrentProject(null));
    act(() => setCurrentProject('projectA'));
    await waitFor(() => expect(host.readContent).toHaveBeenCalledTimes(2));
    expect(container.querySelector('webview')).toBe(webview);
  });

  it('never shows the earlier file under the name of the next one', async () => {
    const { container, rerender } = render(<HTMLRenderer content='<h1>One</h1>' fileRef={pageFile('one.html')} />);
    await waitFor(() => expect(shownIn(container)).toBeDefined());

    rerender(<HTMLRenderer content='<h1>Two</h1>' fileRef={pageFile('two.html')} />);
    expect(shownIn(container)).toBeUndefined();
    await waitFor(() => expect(shownIn(container)?.querySelector('h1')?.textContent).toBe('Two'));
  });

  it('writes a page that is too large for an address, and only then counts it as loaded', async () => {
    files = { 'photo.png': 'photo' };
    host.readContent.mockResolvedValue(`data:image/png;base64,${'A'.repeat(3 * 1024 * 1024)}`);
    const { container } = render(<HTMLRenderer content='<img src="photo.png">' fileRef={pageFile()} />);
    const webview = await listenedTo(container);
    expect(webview.getAttribute('src')).toBe('data:text/html;charset=utf-8,');

    let finish!: () => void;
    let url = 'data:text/html;charset=utf-8,';
    const executeJavaScript = vi.fn((_script: string) => new Promise<void>((resolve) => (finish = resolve)));
    Object.assign(webview, { executeJavaScript, getURL: () => url });
    webview.dispatchEvent(new Event('did-finish-load'));

    expect(executeJavaScript).toHaveBeenCalledOnce();
    expect(executeJavaScript.mock.calls[0][0]).toContain('data:image/png;base64,AAAA');
    await act(async () => finish());
    expect(executeJavaScript.mock.calls[1][0]).not.toContain('document.write');

    // A reload brings back the empty page, a link leads to another one.
    executeJavaScript.mockClear();
    url += '#about';
    webview.dispatchEvent(new Event('did-finish-load'));
    expect(executeJavaScript).toHaveBeenCalledOnce();
    expect(executeJavaScript.mock.calls[0][0]).toContain('document.write');
    executeJavaScript.mockClear();
    url = 'https://example.com/';
    webview.dispatchEvent(new Event('did-finish-load'));
    expect(executeJavaScript.mock.calls.every(([script]) => !script.includes('document.write'))).toBe(true);
  });

  it('shows a page from a chat link the same way as one from the file list', async () => {
    files = { 'style.css': 'p {}', 'a.png': 'picture' };
    const html = '<link rel="stylesheet" href="style.css"><img src="a.png"><h1>Page</h1>';
    const fromList = render(<HTMLRenderer content={html} fileRef={pageFile()} />).container;
    const fromLink = render(
      <HTMLRenderer content={html} fileRef={pageFile()} file_path='/project/index.html' workspace='/project' />
    ).container;
    await waitFor(() => expect(shownIn(fromLink)).toBeDefined());
    await waitFor(() => expect(shownIn(fromList)).toBeDefined());

    expect(load(shownIn(fromLink)?.querySelector('img')?.getAttribute('src'))).toBe('picture');
    expect(fromLink.querySelector('webview')?.getAttribute('src')).toBe(
      fromList.querySelector('webview')?.getAttribute('src')
    );
  });

  it('gives a browser the same page in its closed frame', async () => {
    Reflect.deleteProperty(window, 'electronAPI');
    files = { 'style.css': 'p {}' };
    const { container } = render(
      <HTMLRenderer content='<link rel="stylesheet" href="style.css">' fileRef={pageFile()} />
    );
    await waitFor(() => expect(container.querySelector('iframe')).toBeInTheDocument());

    expect(container.querySelector('iframe')?.srcdoc).toContain('href="data:text/css');
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(requested()).toEqual(['style.css']);
  });
});
