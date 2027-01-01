/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// The real mermaid reads the diagrams. Only the drawing is replaced: jsdom measures no text.
import { render, screen, waitFor } from '@testing-library/react';
import mermaid from 'mermaid';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
const withSettings = (settings: object) => `%%{init: ${JSON.stringify(settings)} }%%\nflowchart TD\nA-->B`;
const withStyle = (value: string) => `stateDiagram-v2\nclassDef k background-image:${value},x:y#35;z\n[*] --> s1:::k`;

describe('MermaidBlock with the real parser', () => {
  const draw = vi.spyOn(mermaid, 'render');

  const show = async (code: string) => {
    render(<MermaidBlock code={code} />);
    // The first diagram of a kind loads its parser.
    await waitFor(() => expect(screen.queryByTestId('mermaid-loading')).toBeNull(), { timeout: 10_000 });
  };

  beforeEach(() => {
    draw.mockReset();
    draw.mockResolvedValue({ svg: '<svg viewBox="0 0 10 10"></svg>', diagramType: 'any' });
  });

  it.each([
    ['colours and line breaks', 'flowchart TD\nA["Server\\n(Node.js)"] --> B\nstyle A fill:#f9f,stroke:#333'],
    ['an address in a label', `flowchart TD\nA["GET ${ADDRESS}"] --> B["getUrl(id)"]`],
    ['a class with url()', 'classDiagram\nclass Photo {\n+url() String\n+image(src) Image\n}'],
    ['a theme', withSettings({ theme: 'forest', themeVariables: { primaryColor: '#fff' } })],
    ['shapes', 'flowchart TD\nA@{ shape: doc, label: "x" } --> B'],
    ['a sequence with a coloured part', 'sequenceDiagram\nrect rgb(1, 2, 3)\nA->>B: get properties\nend'],
  ])('draws a diagram with %s', async (_what, code) => {
    await show(code);
    expect(screen.getByTestId('mermaid-diagram')).toBeInTheDocument();
    expect(draw).toHaveBeenCalledWith(expect.any(String), code);
  });

  it.each([
    ['a picture of a node', `flowchart TD\nA@{ img: "${ADDRESS}", label: "x" }`],
    ['a picture under another name', `flowchart TD\nA@{ label: &k img, *k : "${ADDRESS}" }`],
    ['an icon of an actor', `sequenceDiagram\nparticipant A; properties A: {"icon": "${ADDRESS}"}\nA->>A: x`],
    ['a style with an address', withStyle(`url(${ADDRESS})`)],
    ['a style without a scheme', withStyle('url("//example.com/a.png")')],
    ['a style in other characters', withStyle(`\\75 rl#lpar;${ADDRESS}#rpar;`)],
    ['a choice of pictures', withStyle(`image-set("${ADDRESS}" 1x)`)],
    [
      'a style that the parser puts together',
      `stateDiagram-v2\nclassDef k background-image:u;rl(${ADDRESS})\n[*] --> s1:::k`,
    ],
    [
      'an address that the parser puts together',
      `stateDiagram-v2\nclassDef k background-image:url(ht;tps://example.com/a)\n[*] --> s1:::k`,
    ],
    ['the same in a block diagram', `block-beta\na\nclassDef k background-image:u;rl(${ADDRESS})\nclass a k`],
    ['a style sheet of its own', withSettings({ themeCSS: `*{background:url(${ADDRESS})}` })],
    ['a font of its own', withSettings({ fontFamily: `x;background:u/**/rl(${ADDRESS})` })],
  ])('shows the source of a diagram with %s', async (_what, code) => {
    await show(code);
    expect(screen.getByTestId('mermaid-source')).toHaveTextContent('example.com');
    expect(screen.queryByTestId('mermaid-diagram')).toBeNull();
    expect(draw).not.toHaveBeenCalled();
  });

  it('keeps the text of a label and leaves its picture out', async () => {
    await show('flowchart TD\nA-->B');
    const { db } = await mermaid.mermaidAPI.getDiagramFromText(
      `flowchart TD\nA["<b>x</b><img src='${ADDRESS}' srcset='${ADDRESS} 2x'><p style='color:red'>y</p>"]`
    );
    const label = (db as unknown as { getVertices: () => Map<string, { text?: string }> }).getVertices().get('A')?.text;
    expect(label).toBe('<b>x</b><img><p>y</p>');
  });
});
