/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// Coverage for the PDF stream URL builder: the flattened ChatFileRef query must
// match the backend GET /api/fs/stream contract (kind + pe_id/relative_path |
// path) and percent-encode values so they round-trip through serde_urlencoded.

import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import PDFPreview from '@/renderer/pages/conversation/Preview/components/viewers/PDFViewer';
import { reloadViaViewer } from '@/renderer/pages/conversation/Preview/context/tabReloaderRegistry';
import { buildPdfSrc, buildStreamUrl } from '@/renderer/pages/conversation/Preview/previewUrls';

// As in the app, the same function at every render.
vi.mock('react-i18next', () => {
  const t = (key: string): string => key;
  return { useTranslation: () => ({ t }) };
});

describe('buildStreamUrl', () => {
  it('project ref → kind + pe_id + relative_path (no path)', () => {
    const url = new URL(
      buildStreamUrl({ kind: 'project', pe_id: 'peA', relative_path: 'docs/a b/日本.pdf' }),
      'http://host'
    );
    expect(url.pathname).toBe('/api/fs/stream');
    expect(url.searchParams.get('kind')).toBe('project');
    expect(url.searchParams.get('pe_id')).toBe('peA');
    // Decoded value round-trips (spaces / slashes / CJK).
    expect(url.searchParams.get('relative_path')).toBe('docs/a b/日本.pdf');
    expect(url.searchParams.get('path')).toBeNull();
  });

  it('local ref → kind + path (no pe fields)', () => {
    const url = new URL(buildStreamUrl({ kind: 'local', path: '/ws/x y.pdf' }), 'http://host');
    expect(url.searchParams.get('kind')).toBe('local');
    expect(url.searchParams.get('path')).toBe('/ws/x y.pdf');
    expect(url.searchParams.get('pe_id')).toBeNull();
    expect(url.searchParams.get('relative_path')).toBeNull();
  });

  it('upload ref → kind + path', () => {
    const url = new URL(buildStreamUrl({ kind: 'upload', path: '/up/z.pdf' }), 'http://host');
    expect(url.searchParams.get('kind')).toBe('upload');
    expect(url.searchParams.get('path')).toBe('/up/z.pdf');
  });

  it('percent-encodes special chars in the raw query', () => {
    const raw = buildStreamUrl({ kind: 'project', pe_id: 'p', relative_path: 'a b/c.pdf' });
    // URLSearchParams form-encoding: space → '+', '/' → '%2F'.
    expect(raw).toContain('relative_path=a+b%2Fc.pdf');
  });
});

describe('buildPdfSrc', () => {
  it('builds a stream URL when a fileRef is present', () => {
    expect(buildPdfSrc({ kind: 'local', path: '/x.pdf' })).toContain('/api/fs/stream?kind=local');
  });

  it('falls back to inline content when no fileRef', () => {
    expect(buildPdfSrc(undefined, 'blob:abc')).toBe('blob:abc');
    expect(buildPdfSrc(undefined, undefined)).toBe('');
  });
});

describe('the view of a PDF file', () => {
  const file = { kind: 'project', pe_id: 'pe-1', relative_path: 'plan.pdf' } as const;
  const show = (): ReturnType<typeof render> => render(createElement(PDFPreview, { tabId: 'tab-1', fileRef: file }));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('is a frame in a browser, and loads the file again when it has changed', () => {
    vi.stubGlobal('electronAPI', undefined);
    const { container } = show();
    const frame = container.querySelector('iframe');
    expect(frame?.getAttribute('src')).toBe(buildStreamUrl(file));
    expect(container.querySelector('webview')).toBeNull();

    act(() => void reloadViaViewer('tab-1'));
    expect(container.querySelector('iframe')).not.toBe(frame);
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe(buildStreamUrl(file));
  });

  it('is the webview in the desktop app', () => {
    vi.stubGlobal('electronAPI', {});
    const { container } = show();
    const view = container.querySelector('webview');
    expect(view?.getAttribute('src')).toBe(buildStreamUrl(file));
    expect(container.querySelector('iframe')).toBeNull();

    let address = new URL(buildStreamUrl(file), window.location.href).href;
    const calls = { getURL: () => address, reload: vi.fn(), loadURL: vi.fn(async () => {}) };
    Object.assign(view!, calls);
    reloadViaViewer('tab-1');
    expect([calls.reload.mock.calls.length, calls.loadURL.mock.calls.length]).toEqual([1, 0]);
    // A link in the file has led to a website.
    address = 'https://example.com/';
    reloadViaViewer('tab-1');
    expect(calls.loadURL).toHaveBeenCalledWith(buildStreamUrl(file));
  });

  it.each([
    ['the desktop app', {}, 'webview'],
    ['a browser', undefined, 'iframe'],
  ])('goes on with what is opened in the same tab: %s', (_where, electronAPI, kind) => {
    vi.stubGlobal('electronAPI', electronAPI);
    const { container, rerender } = show();
    const open = (fileRef: object, lastModified?: number): Element | null => {
      rerender(createElement(PDFPreview, { tabId: 'tab-1', fileRef: { ...file, ...fileRef }, lastModified }));
      return container.querySelector(kind);
    };
    for (const relative_path of ['next.pdf', 'last.pdf']) {
      expect(open({ relative_path })?.getAttribute('src')).toBe(buildStreamUrl({ ...file, relative_path }));
    }

    // The same file keeps its place in the document, until it has changed.
    const view = open({}, 1);
    expect(view).not.toBeNull();
    expect(open({}, 1)).toBe(view);
    const changed = open({}, 2);
    expect(changed).not.toBe(view);
    expect(changed?.getAttribute('src')).toBe(buildStreamUrl(file));
  });

  it('says so when there is no file to show', () => {
    vi.stubGlobal('electronAPI', {});
    const { container } = render(createElement(PDFPreview, { tabId: 'tab-1' }));
    expect(container.querySelector('webview')).toBeNull();
    expect(container.textContent).toContain('preview.pdf.pathMissing');
  });
});
