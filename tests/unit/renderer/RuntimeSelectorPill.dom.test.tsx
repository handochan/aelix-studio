/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import RuntimeSelectorPill from '@/renderer/components/agent/RuntimeSelectorPill';

vi.mock('@/renderer/components/agent/MarqueePillLabel', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('@icon-park/react', () => ({
  Loading: ({ className }: { className?: string }) => <span aria-hidden='true' className={className} />,
}));

vi.mock('@arco-design/web-react', () => ({
  Button: React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
    ({ children, ...props }, ref) => (
      <button ref={ref} type='button' {...props}>
        {children}
      </button>
    )
  ),
}));

describe('RuntimeSelectorPill', () => {
  it('forwards dropdown trigger props and ref to the button anchor', () => {
    const ref = React.createRef<HTMLButtonElement>();

    render(
      <RuntimeSelectorPill
        ref={ref}
        testId='runtime-pill'
        className='pill'
        label='Auto'
        data-dropdown-anchor='model'
        aria-expanded='true'
      />
    );

    const button = screen.getByTestId('runtime-pill');
    expect(button).toHaveAttribute('data-dropdown-anchor', 'model');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(ref.current).toBe(button);
  });

  it('keeps the full label for screen readers and as a tooltip when its name can be left out', () => {
    render(
      <>
        <RuntimeSelectorPill testId='named' className='pill' label='Tools · Inherited' labelPrefix='Tools' />
        <RuntimeSelectorPill testId='plain' className='pill' label='Auto' />
      </>
    );

    const named = screen.getByRole('button', { name: 'Tools · Inherited' });
    expect(named).toBe(screen.getByTestId('named'));
    expect(named).toHaveAttribute('title', 'Tools · Inherited');
    expect(screen.getByTestId('plain')).not.toHaveAttribute('title');
    expect(screen.getByTestId('plain')).not.toHaveAttribute('aria-label');
  });
});
