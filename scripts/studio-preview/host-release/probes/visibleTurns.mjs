/** Runs in the page. Keeps every change of chat, visible turns and Send state, by turn name only. */
function record(names) {
  // Replies render inside a shadow root.
  const text = (node) =>
    node.nodeType === Node.TEXT_NODE
      ? node.data
      : [...(node.shadowRoot?.childNodes ?? []), ...node.childNodes].map(text).join('');
  const name = (value) => {
    const found = Object.entries(names).flatMap(([marker, label]) => {
      const count = value.split(marker).length - 1;
      return count ? [count === 1 ? label : `${label}*${count}`] : [];
    });
    return found.join('+') || 'other';
  };
  const all = (id) => [...document.querySelectorAll(`[data-testid="${id}"]`)];
  const recorded = { startedAt: new Date().toISOString(), changes: [] };
  window.__visibleTurns = recorded;
  const started = performance.now();
  let last;
  setInterval(() => {
    const change = [
      /^#\/conversation\/([^/]+)$/.exec(window.location.hash)?.[1] ?? null,
      all('message-text-content').map((node) => name(text(node))),
      all('sendbox-send-btn').map((button) => (button.disabled ? 'off' : 'on')),
    ];
    const key = JSON.stringify(change);
    if (key === last) return;
    last = key;
    recorded.changes.push([Math.round(performance.now() - started), ...change]);
    if (recorded.changes.length > 60) recorded.changes.shift();
  }, 20);
}

/** Record what this window shows from now on. A failed turn check needs the order, not only the last state. */
export function recordVisibleTurns(page, names) {
  return page.evaluate(record, names);
}

/** Read the record of a window that is still open, or null. */
export async function readVisibleTurns(page) {
  return (await page?.evaluate(() => window.__visibleTurns).catch(() => null)) ?? null;
}
