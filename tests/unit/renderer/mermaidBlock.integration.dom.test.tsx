/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// The real mermaid reads and draws the diagrams. jsdom measures nothing, so here every text has the same size. It
// also never ends the loading of a picture, and writes the namespace of an element twice when it is an attribute.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import mermaid from 'mermaid';
import React from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({ openPreview: vi.fn() }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-syntax-highlighter', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <pre data-testid='mermaid-source'>{children}</pre>,
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/hljs', () => ({ vs: {}, vs2015: {} }));

vi.mock('@arco-design/web-react', () => ({
  Message: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/renderer/utils/ui/clipboard', () => ({
  copyText: vi.fn().mockResolvedValue(undefined),
}));

import MermaidBlock from '@/renderer/components/Markdown/MermaidBlock';

const ADDRESS = 'https://example.com/a.png';
const SIZES = {
  getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }),
  getComputedTextLength: () => 10,
  getTotalLength: () => 10,
  getPointAtLength: () => ({ x: 1, y: 1 }),
};
type View = Window & typeof globalThis;

describe('MermaidBlock with the real mermaid', () => {
  const draw = vi.spyOn(mermaid, 'render');
  const write = XMLSerializer.prototype.serializeToString;
  const append = Node.prototype.appendChild;
  /** The rule of the frame, each time that something was put into it. */
  const rules: string[] = [];
  /** What came into the page while a diagram was drawn. */
  const inPage: Element[] = [];
  const watcher = new MutationObserver((changes) =>
    inPage.push(...changes.flatMap(({ addedNodes }) => [...addedNodes].filter((node) => node instanceof Element)))
  );

  beforeAll(() => {
    Object.assign(SVGElement.prototype, SIZES);
    XMLSerializer.prototype.serializeToString = function (root) {
      return write.call(this, root).replace(/(<[^<>]* xmlns="[^"]*"[^<>]*) xmlns="[^"]*"/g, '$1');
    };
    Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
      append.call(this, node);
      const view = (node as Node as HTMLIFrameElement).contentWindow as View | undefined;
      if (view) {
        Object.assign(view.SVGElement.prototype, SIZES);
        Object.defineProperty(view.HTMLImageElement.prototype, 'complete', { get: () => true });
        const appendInFrame = view.Node.prototype.appendChild;
        view.Node.prototype.appendChild = function <U extends Node>(this: Node, part: U): U {
          rules.push(view.document.head.querySelector('meta')?.content ?? 'none');
          return appendInFrame.call(this, part) as U;
        };
      }
      return node;
    };
  });

  beforeEach(() => {
    rules.length = 0;
    inPage.length = 0;
    draw.mockClear();
    watcher.observe(document.body, { childList: true });
  });

  afterEach(() => {
    cleanup();
    watcher.disconnect();
  });

  afterAll(() => {
    Node.prototype.appendChild = append;
    XMLSerializer.prototype.serializeToString = write;
    for (const name of Object.keys(SIZES)) Reflect.deleteProperty(SVGElement.prototype, name);
  });

  const show = async (code: string): Promise<void> => {
    render(<MermaidBlock code={code} />);
    // The first diagram of a kind loads its parser.
    await waitFor(() => expect(screen.queryByTestId('mermaid-loading')).toBeNull(), { timeout: 10_000 });
  };

  /** The drawing in the picture that is shown. */
  const shown = (): Document => {
    const address = screen.getByTestId('mermaid-diagram').querySelector('image')?.getAttribute('href') ?? '';
    expect(address).toMatch(/^data:image\/svg\+xml,/);
    return new DOMParser().parseFromString(decodeURIComponent(address.slice(address.indexOf(',') + 1)), 'text/xml');
  };

  it.each([
    ['flowchart', 'flowchart TD\nA["서버<br/><b>중요</b>"] --> B\nstyle A fill:#f9f,stroke:#333', '중요'],
    ['sequence', 'sequenceDiagram\nrect rgb(1, 2, 3)\nA->>B: 로그인\nend', '로그인'],
    ['class', 'classDiagram\nclass Photo {\n+url() String\n+image(src) Image\n}', '+url() : String'],
    ['state', 'stateDiagram-v2\n[*] --> 대기', '대기'],
    ['git graph', 'gitGraph\ncommit id: "처음"\nbranch dev\ncommit id: "기능"', '기능'],
    ['journey', 'journey\nsection 일\n설계: 5: 나', '설계'],
    ['pie', 'pie title 비율\n"가" : 1\n"나" : 2', '비율'],
    ['timeline', 'timeline\n2020 : 시작', '시작'],
  ])('draws a %s diagram in a frame that loads nothing, and shows it as a picture', async (_kind, code, text) => {
    await show(code);
    expect(shown().documentElement.textContent).toContain(text);

    expect(rules.length).toBeGreaterThan(0);
    expect([...new Set(rules)]).toEqual([
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
    ]);
    // Nothing stays behind, and the page finds its own parts as before.
    expect(document.querySelector('iframe')).toBeNull();
    expect(Object.keys(document)).not.toContain('querySelector');
    expect(Object.keys(document)).not.toContain('getElementById');
  });

  it('keeps the arrow head of a coloured line', async () => {
    await show('flowchart LR\nA --> B\nlinkStyle 0 stroke:red');
    const line = shown().querySelector('[marker-end]')?.getAttribute('marker-end');
    const name = /#(.+)\)/.exec(line ?? '')?.[1] ?? '';
    expect(name).toMatch(/_red$/);
    expect(shown().querySelector(`[id="${name}"] path`)?.getAttribute('stroke')).toBe('red');
  });

  it('draws in the font of the text around it', async () => {
    render(
      <div style={{ fontFamily: 'Georgia' }}>
        <pre style={{ fontFamily: 'monospace' }}>
          <MermaidBlock code={'flowchart LR\nA --> B'} />
        </pre>
      </div>
    );
    await waitFor(() => expect(screen.queryByTestId('mermaid-loading')).toBeNull());
    expect(shown().querySelector('style')?.textContent).toMatch(/^#\S+?\{font-family:Georgia;/);
  });

  it('draws a style, a font and a label with an address in the frame only', async () => {
    const settings = JSON.stringify({
      themeCSS: `*{background:url(${ADDRESS})}`,
      fontFamily: `x;background:url(${ADDRESS})`,
    });
    const label = `<img src='${ADDRESS}'><span style='color:red'>글</span>`;
    await show(`%%{init: ${settings} }%%\nflowchart TD\nA["${label}"] --> B\nclassDef k background-image:none`);
    expect(shown().querySelector('span[style="color:red"]')?.textContent).toBe('글');
    expect(inPage.filter((part) => part.outerHTML.includes('example.com'))).toEqual(
      inPage.filter((part) => part.querySelector('[data-testid="mermaid-copy"]'))
    );
  });

  it('measures a formula of a sequence diagram without the pictures and styles around it', async () => {
    const label = `$$x$$ <img src='${ADDRESS}'><b style='background:url(${ADDRESS})'>글</b>`;
    await show(`sequenceDiagram\nparticipant A as ${label}\nA->>B: ${label}`);
    const measured = inPage.filter((part) => part.id === 'katex-temp');
    expect(measured.length).toBeGreaterThan(0);
    for (const part of measured) {
      expect(part.textContent).toContain('글');
      expect(part.outerHTML).not.toContain('example.com');
    }
  });

  it.each([
    ['a picture', `flowchart TD\nA@{ img: "${ADDRESS}", label: "x" }`],
    ['a picture under another name', `flowchart TD\nA@{ label: &k img, *k : "${ADDRESS}" }`],
  ])('shows the source when a node is %s', async (_what, code) => {
    await show(code);
    expect(screen.getByTestId('mermaid-source')).toHaveTextContent('example.com');
    expect(screen.queryByTestId('mermaid-diagram')).toBeNull();
    expect(draw).not.toHaveBeenCalled();
  });

  it('draws the next diagram after one with wrong settings', async () => {
    const wrong = { theme: 'base', themeVariables: { primaryColor: 'url(x:y)' } };
    await show(`%%{init: ${JSON.stringify(wrong)} }%%\nflowchart TD\nA-->B`);
    expect(screen.getByTestId('mermaid-source')).toBeInTheDocument();
    cleanup();
    await show('flowchart TD\nA["다음"] --> B');
    expect(shown().documentElement.textContent).toContain('다음');
  });
});
