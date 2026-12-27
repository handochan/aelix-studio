import { render } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import MarqueePillLabel from '@/renderer/components/agent/MarqueePillLabel';

const layout = vi.hoisted(() => ({ isMobile: false }));

vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => layout,
}));

/** The copy of the label that is on screen. The others measure it, or run while the pointer is on it. */
const shownIn = (container: HTMLElement) =>
  [...container.firstElementChild!.children].find((copy) => !copy.classList.contains('invisible'))!;

describe('MarqueePillLabel', () => {
  it.each([false, true])('lets only the name of a setting shrink (mobile: %s)', (isMobile) => {
    layout.isMobile = isMobile;
    const { container } = render(<MarqueePillLabel prefix='Permission'>Permission · Ask</MarqueePillLabel>);

    const shown = shownIn(container);
    const [name, value] = shown.children;
    expect(shown).toHaveClass('flex');
    expect(shown.textContent).toBe('Permission · Ask');
    expect(name.textContent).toBe('Permission · ');
    expect(name).toHaveClass('pill-label-name', 'min-w-0', 'text-ellipsis');
    expect(value).toHaveClass('shrink-0');
  });

  it('marks the name in every copy, so that a narrow row can leave it out everywhere', () => {
    layout.isMobile = false;
    const { container } = render(<MarqueePillLabel prefix='Tools'>Tools · Inherited</MarqueePillLabel>);

    // One copy measures, one is shown, and the running copy holds the text twice.
    expect(container.querySelectorAll('.pill-label-name')).toHaveLength(4);
  });

  it.each([
    ['another text is shown instead of the setting', 'Ask → Yolo'],
    ['the value only begins like the name', 'Permissions'],
  ])('keeps a label whole when %s', (_case, label) => {
    layout.isMobile = false;
    const { container } = render(<MarqueePillLabel prefix='Permission'>{label}</MarqueePillLabel>);

    expect(container.querySelector('.pill-label-name')).toBeNull();
    expect(shownIn(container).textContent).toBe(label);
  });
});
