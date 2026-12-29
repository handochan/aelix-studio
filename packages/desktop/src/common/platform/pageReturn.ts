/**
 * @license
 * Copyright 2026 Aelix
 * SPDX-License-Identifier: Apache-2.0
 *
 * A browser can put a page to sleep: on a locked phone, on a laptop with its lid closed, in a tab that nobody looks at.
 * A WebSocket can die in that time without a sign. It still says OPEN, but nothing arrives any more.
 */

/** A shorter absence is not worth a new connection. */
const LONG_ABSENCE_MS = 10_000;
/** The network often comes back a moment after the page. The connections are new then. */
const SAME_RETURN_MS = 10_000;

const renewals = new Set<() => void>();
let hiddenSince: number | undefined;
/** A renewal waits, because the page is hidden or the network is away. */
let isDue = false;
/** The last renewal, as long as nothing has happened since that could have cut the connections. */
let renewedAt = -Infinity;

const isSignInPage = (): boolean => window.location.pathname === '/login' || window.location.hash.includes('/login');

function renew(): void {
  isDue = document.visibilityState === 'hidden' || !navigator.onLine;
  if (isDue || isSignInPage()) return;
  renewedAt = Date.now();
  for (const run of renewals) run();
}

function watchPage(): void {
  if (document.visibilityState === 'hidden') hiddenSince = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenSince = Date.now();
      renewedAt = -Infinity;
      return;
    }
    const absence = hiddenSince === undefined ? 0 : Date.now() - hiddenSince;
    hiddenSince = undefined;
    if (isDue || absence >= LONG_ABSENCE_MS) renew();
  });
  window.addEventListener('offline', () => {
    // An event from before the page slept can arrive after it, when the network is back already.
    if (!navigator.onLine) renewedAt = -Infinity;
  });
  window.addEventListener('online', () => {
    if (Date.now() - renewedAt >= SAME_RETURN_MS) renew();
  });
}

/**
 * Run `renewConnection` once when the page is looked at again after a longer absence, and once when the network comes
 * back: never while the page is hidden, and not on the sign-in page. For pages in a browser only.
 */
export function onPageReturn(renewConnection: () => void): void {
  if (typeof document === 'undefined') return;
  if (!renewals.size) watchPage();
  renewals.add(renewConnection);
}
