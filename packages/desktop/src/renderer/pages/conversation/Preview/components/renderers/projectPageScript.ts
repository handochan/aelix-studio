/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runs in a previewed page before the scripts of the page.
 *
 * Such a page has no address of its own. The browser engine gives it no storage, and asking
 * for it is an error that stops the script right there. A link to a place within the page is
 * refused as well. So the page gets storage that lasts until it is closed or refreshed, with
 * nothing saved, and its links scroll to their place. The preview shows one page of the project:
 * it stays when a link or a form leads to another one.
 */
export const PROJECT_PAGE_SCRIPT = `{
  // The items are plain properties, so that localStorage.theme works like getItem('theme').
  class PageStorage {
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; }
    setItem(key, value) { this[key] = value; }
    removeItem(key) { delete this[key]; }
    clear() { for (const key of Object.keys(this)) delete this[key]; }
    key(index) { return Object.keys(this)[index] ?? null; }
    get length() { return Object.keys(this).length; }
  }
  // Pages add their own helpers there.
  Object.setPrototypeOf(PageStorage.prototype, Storage.prototype);
  const createStorage = () =>
    new Proxy(new PageStorage(), { set: (items, key, value) => Reflect.set(items, key, String(value)) });
  const define = (owner, name, value) =>
    Object.defineProperty(owner, name, { value, writable: true, configurable: true });
  define(window, 'localStorage', createStorage());
  define(window, 'sessionStorage', createStorage());
  define(document, 'cookie', '');
  crypto.randomUUID ??= () =>
    '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (digit) =>
      (digit ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (digit / 4)))).toString(16)
    );

  const find = (name) => document.getElementById(name) ?? document.getElementsByName(name)[0];
  const isFullAddress = (address) => /^\\s*(?:[a-z][a-z\\d+.-]*:|\\/\\/)/i.test(address ?? '');
  // An address without a scheme, unless the page says that it starts from a website.
  const isProjectPage = (address) =>
    !isFullAddress(address) && !isFullAddress(document.querySelector('base[href]')?.getAttribute('href'));
  // The page may have an Element or a history of its own, and may wrap the other two.
  const { Element, history, addEventListener, removeEventListener } = window;
  // On the window, and at the end there, to come after the page's own listeners.
  const listenLast = (type, listener) => {
    let latest;
    addEventListener(type, (event) => {
      // Within another event of its kind the listener is in place. Moving it would skip the outer one.
      if (latest?.eventPhase) return;
      latest = event;
      removeEventListener(type, listener);
      addEventListener(type, listener);
    }, true);
  };
  listenLast('submit', (event) => {
    const { target, submitter } = event;
    // Pages also give events of their own this name.
    if (target.localName !== 'form') return;
    const read = (name) => submitter?.getAttribute('form' + name) ?? target.getAttribute(name);
    if (/^dialog$/i.test(read('method') ?? '')) return;
    const address = read('action');
    if (address !== null && isProjectPage(address)) event.preventDefault();
  });
  listenLast('click', (event) => {
    const link = event.composedPath().find((node) => node instanceof Element && node.matches('a, area'));
    // A drawing may have the older form of the address.
    const hash = link?.getAttribute('href') ?? link?.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (typeof hash !== 'string' || event.defaultPrevented) return;
    if (!hash.startsWith('#')) {
      if (isProjectPage(hash)) event.preventDefault();
      return;
    }
    event.preventDefault();
    const oldURL = location.href;
    try {
      // Pages that switch views by their address wait for this event.
      history.pushState(null, '', hash);
      const newURL = location.href;
      if (newURL !== oldURL) window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL }));
    } catch {
      // In the closed frame of a browser it is the other way around: only this is allowed.
      location.hash = hash;
    }
    const name = hash.slice(1);
    let place = /^(top)?$/i.test(name) ? document.documentElement : find(name);
    try { place ??= find(decodeURIComponent(name)); } catch {}
    place?.scrollIntoView();
  });
  document.currentScript?.remove();
}`;
