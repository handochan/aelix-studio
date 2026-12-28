/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { type ChatFileRef, localFileRef } from '@/common/types/chatFile';
import { PROJECT_PAGE_SCRIPT } from './projectPageScript';

export type ProjectFileRef = Extract<ChatFileRef, { kind: 'project' }>;

export type EmbeddedPage = {
  html: string;
  /** The address each embedded file has in the source of the page, by the data URL that took its place. */
  addresses: Map<string, string>;
};

const STYLE = /\.css$/i;
const SCRIPT = /\.(?:m?js|jsx)$/i;
const PICTURE = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const FONT = /\.(?:otf|ttf|woff2?)$/i;
const KINDS = [STYLE, SCRIPT, PICTURE, FONT];

/** `@import "…"`, `@import url(…)` and `url(…)`. The address is in one of the groups after the first. */
const CSS_ADDRESS =
  /(@import\s+)?url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;

// Reading: every file once, no matter how often the page uses it.
const MAX_FILES = 1000;
const MAX_READ_BYTES = 50 * 1024 * 1024;
/** Styles are searched for more addresses, which costs far more than passing on a picture. */
const STYLE_WEIGHT = 5;
/** Few enough to leave the rest of the app its connections to the Host. */
const PARALLEL_READS = 4;
const READ_TIMEOUT_MS = 10_000;

// Putting together: this happens in one go, so every use of a file counts, not only the first.
/** Room for all that may be read: as a data URL, a picture is a third longer than its file. */
const MAX_PAGE_LENGTH = 68 * 1024 * 1024;
const MIN_USE_LENGTH = 1024;
/** Each level of `@import` encodes everything below it once more. */
const MAX_IMPORT_DEPTH = 8;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A plain name such as `100%.png`.
    return segment;
  }
}

/**
 * The project path that a relative address in the file at `from` points to.
 *
 * Undefined when the address leaves the project folder or is not relative: another
 * scheme or host, and a path from the root of the disk, never name a project file.
 */
export function resolveProjectPath(from: string, address: string): string | undefined {
  const path = address.trim().split(/[?#]/)[0].replace(/\\/g, '/');
  if (!path || path.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(path)) return;
  const parts = from.split('/').slice(0, -1);
  for (const segment of path.split('/').map(decodeSegment)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return;
      parts.pop();
    } else if (/[\\/]/.test(segment)) {
      return;
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

/** What the relative addresses of a page start from: the page itself, or its `<base>`. */
function baseOf(parsed: Document, page: string): string | undefined {
  const base = parsed.querySelector('base[href]')?.getAttribute('href')?.trim().split(/[?#]/)[0];
  if (!base) return page;
  // A folder stands for any file in it.
  return resolveProjectPath(page, /(?:^|[\\/])\.{0,2}$/.test(base) ? `${base}/-` : base);
}

/** Decide what takes the place of an address. Without an answer it stays as it is. */
type UseFile = (path: string, address: string) => string | undefined | void;

function locate(from: string, address: string, ...kinds: RegExp[]): string | undefined {
  const path = resolveProjectPath(from, address);
  return path && kinds.some((kind) => kind.test(path)) ? path : undefined;
}

function replaceInCss(css: string, from: string, use: UseFile): string {
  return css.replace(CSS_ADDRESS, (match: string, _prefix: unknown, ...groups: Array<string | undefined>) => {
    const address = groups.slice(0, 5).find((group) => group !== undefined) ?? '';
    const isImport = /^@import/i.test(match);
    const path = isImport ? locate(from, address, STYLE) : locate(from, address, PICTURE, FONT);
    const url = path && use(path, address);
    if (!url) return match;
    return isImport ? `@import url("${url}")` : match.replace(address, () => url);
  });
}

function replaceInPage(parsed: Document, from: string, use: UseFile): void {
  const replaceAttribute = (tag: string, attribute: string, kind: RegExp) => {
    for (const element of parsed.querySelectorAll(`${tag}[${attribute}]`)) {
      const address = element.getAttribute(attribute) ?? '';
      const path = locate(from, address, kind);
      const url = path && use(path, address);
      if (!url) continue;
      element.setAttribute(attribute, url);
      // The hash is that of the file, and an embedded style is no longer the same.
      element.removeAttribute('integrity');
    }
  };
  replaceAttribute('link', 'href', STYLE);
  replaceAttribute('script', 'src', SCRIPT);
  replaceAttribute('img', 'src', PICTURE);
  for (const element of parsed.querySelectorAll('style')) {
    const css = element.textContent ?? '';
    const replaced = replaceInCss(css, from, use);
    if (replaced !== css) element.textContent = replaced;
  }
  for (const element of parsed.querySelectorAll('[style]')) {
    const css = element.getAttribute('style') ?? '';
    const replaced = replaceInCss(css, from, use);
    if (replaced !== css) element.setAttribute('style', replaced);
  }
}

/** `length` is the most characters the file takes in the page, however it is written there. */
type ProjectFile = { content: string; length: number };

/** `depth` counts the style sheets that lead from the page to the file. */
type WantedFile = { path: string; depth: number };

/** Read the wanted files, and through their styles the files those name in turn, until `signal` says stop. */
async function readFiles(
  page: ProjectFileRef,
  projectId: string,
  signal: AbortSignal,
  files: Map<string, ProjectFile>,
  findFiles: (want: UseFile) => void
): Promise<void> {
  const known = new Set<string>();
  const styles: WantedFile[] = [];
  const others: WantedFile[] = [];
  const want = (path: string, depth: number): void => {
    const isStyle = STYLE.test(path);
    if (known.has(path) || known.size >= MAX_FILES || (isStyle && depth > MAX_IMPORT_DEPTH)) return;
    known.add(path);
    (isStyle ? styles : others).push({ path, depth });
  };
  findFiles((path) => want(path, 0));
  if (!known.size) return;

  const project = await ipcBridge.project.get.invoke({ project_id: projectId });
  const root = project.explorer.entries.find((entry) => entry.pe_id === page.pe_id)?.display_path;
  if (root === undefined) return;

  let room = MAX_READ_BYTES;
  const read = async ({ path, depth }: WantedFile): Promise<void> => {
    // The Host follows a link in the project when it reads, even out of the project folder. It
    // does compare real paths when asked which project file a path on the disk belongs to.
    const request = { project_id: projectId, file: localFileRef(`${root}/${path}`) };
    const { file } = await ipcBridge.project.resolveRef.invoke(request);
    if (file.kind !== 'project' || file.pe_id !== page.pe_id) return;
    // A link must not pass off another kind of file either.
    if (!KINDS.some((kind) => kind.test(path) && kind.test(file.relative_path))) return;

    const { size } = await ipcBridge.fs.getContentMetadata.invoke({ file });
    const isStyle = STYLE.test(path);
    const bytes = isStyle ? STYLE_WEIGHT * size : size;
    if (bytes > room || signal.aborted) return;
    room -= bytes;
    const content = await ipcBridge.fs.readContent.invoke({ file, encoding: isStyle ? 'utf8' : 'dataurl' });
    files.set(path, { content, length: isStyle ? 3 * size : content.length });
    if (isStyle) replaceInCss(content, path, (next) => want(next, depth + 1));
  };

  await new Promise<void>((resolve) => {
    let reading = 0;
    const readMore = (): void => {
      while (reading < PARALLEL_READS && !signal.aborted) {
        // The look of a page depends on its styles first.
        const next = styles.shift() ?? others.shift();
        if (!next) break;
        reading++;
        void read(next)
          .catch(() => {})
          .finally(() => {
            reading--;
            readMore();
          });
      }
      if (!reading) resolve();
    };
    readMore();
  });
}

/** Encode what `encodeURIComponent` leaves as well, so that nothing in the address can end it in CSS or HTML. */
const encodeStyle = (css: string): string =>
  encodeURIComponent(css).replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);

/** Make the data URLs for one page. Each use of a file takes from the room that the page has. */
function createUrls(files: Map<string, ProjectFile>): (path: string, importers: string[]) => string | undefined {
  let room = MAX_PAGE_LENGTH;
  const urlFor = (path: string, importers: string[]): string | undefined => {
    const file = files.get(path);
    const isStyle = STYLE.test(path);
    if (!file || (isStyle && (importers.includes(path) || importers.length > MAX_IMPORT_DEPTH))) return;
    const length = Math.max(file.length, MIN_USE_LENGTH) * (importers.length + 1);
    if (length > room) return;
    room -= length;
    if (!isStyle) return file.content;
    const chain = [...importers, path];
    return `data:text/css;charset=utf-8,${encodeStyle(replaceInCss(file.content, path, (next) => urlFor(next, chain)))}`;
  };
  return urlFor;
}

/**
 * Give a page that was opened from the file list its own styles, pictures, fonts and scripts.
 *
 * The file list knows a file only as a project reference. Such a page has no address on
 * the disk that its relative files could be found from, so they are read through the same
 * kind of reference and put into the page as data URLs. Only the address changes: `defer`,
 * `media` or `type="module"` keep their meaning.
 *
 * The page is shown without a file that lies outside the project folder, that is not of the
 * kind the element is for, or that goes beyond the limits above. The scripts of a page can
 * read what is embedded in it, so an `<img>` must not bring in just any file of the project.
 */
export async function embedProjectFiles(
  html: string,
  page: ProjectFileRef,
  projectId: string,
  signal: AbortSignal
): Promise<EmbeddedPage> {
  const addresses: EmbeddedPage['addresses'] = new Map();
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const from = baseOf(parsed, page.relative_path);

  if (from !== undefined) {
    // The browser would prefer these over the embedded picture and then fail to load them.
    for (const element of parsed.querySelectorAll('img[srcset], picture > source[srcset]')) {
      const [address] = (element.getAttribute('srcset') ?? '').trim().split(/[\s,]/);
      if (!locate(from, address, PICTURE)) continue;
      if (element.localName === 'source') {
        element.remove();
      } else {
        element.removeAttribute('srcset');
        if (!element.hasAttribute('src')) element.setAttribute('src', address);
      }
    }

    const files = new Map<string, ProjectFile>();
    const reading = new AbortController();
    const stop = () => reading.abort();
    const timer = setTimeout(stop, READ_TIMEOUT_MS);
    signal.addEventListener('abort', stop);
    await Promise.race([
      readFiles(page, projectId, reading.signal, files, (want) => replaceInPage(parsed, from, want)).catch(() => {}),
      new Promise((resolve) => reading.signal.addEventListener('abort', resolve)),
    ]);
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    stop();
    if (signal.aborted) return { html, addresses };

    const urlFor = createUrls(files);
    replaceInPage(parsed, from, (path, address) => {
      const url = urlFor(path, []);
      if (url) addresses.set(url, address);
      return url;
    });
  }

  // In the policy of a page, 'self' stands for its own files. Those are data URLs here.
  for (const policy of parsed.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]')) {
    policy.setAttribute('content', (policy.getAttribute('content') ?? '').replace(/'self'/gi, "'self' data:"));
  }
  // At the very start: every script of the page comes later, and so does its policy.
  const script = parsed.createElement('script');
  script.textContent = PROJECT_PAGE_SCRIPT;
  parsed.head.prepend(script);

  const doctype = parsed.doctype ? new XMLSerializer().serializeToString(parsed.doctype) : '';
  return { html: doctype + parsed.documentElement.outerHTML, addresses };
}

/** Put the addresses from the source back into a part of an embedded page. */
export function restoreAddresses(html: string, addresses: EmbeddedPage['addresses']): string {
  return html.replace(/data:[^"'()&<>\s]+/g, (url) => addresses.get(url) ?? url);
}
