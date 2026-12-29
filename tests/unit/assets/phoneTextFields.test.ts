/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * An iPhone zooms the page in when a field with text below 16px gets the focus.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postcss, { type AtRule, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const renderer = resolve(__dirname, '../../../packages/desktop/src/renderer');
const parse = (file: string) => postcss.parse(readFileSync(join(renderer, file), 'utf8'));
const isPhone = (rule: Rule) => /max-width:\s*76[78]px/.test((rule.parent as AtRule | undefined)?.params ?? '');

describe('text fields at phone width', () => {
  it('have 16px, and the hidden fields of the code editor and the terminal keep theirs', () => {
    const sizes: string[] = [];
    parse('styles/themes/base.css').walkRules((rule) => {
      if (isPhone(rule) && rule.selector.includes('textarea'))
        rule.walkDecls('font-size', (size) => void sizes.push(`${rule.selector} ${size.value} ${size.important}`));
    });
    expect(sizes).toEqual([':root :is(input, textarea, select):not(.inputarea, .xterm-helper-textarea) 16px true']);
  });

  it('are not made smaller again by a stronger rule', () => {
    const smaller: string[] = [];
    const files = readdirSync(renderer, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.css'));
    for (const file of files) {
      parse(file).walkRules(/input|textarea|select/, (rule) => {
        rule.walkDecls('font-size', ({ value, important }) => {
          if (important && isPhone(rule) && Number.parseFloat(value) < 16) smaller.push(`${file}: ${rule.selector}`);
        });
      });
    }
    expect(smaller).toEqual([]);
  });
});
