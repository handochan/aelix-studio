/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { type ChatFileRef, localFileRef } from '@/common/types/chatFile';

export type ProjectFileRef = Extract<ChatFileRef, { kind: 'project' }>;

export type EmbeddedPage = {
  html: string;
  /** The address each embedded file has in the source of the page, by the data URL that took its place. */
  addresses: Map<string, string>;
};

const STYLE = /\.css$/i;
const SCRIPT = /\.(?:m?js|jsx)$/i;
const PICTURE = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const PICTURE_OR_FONT = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp|otf|ttf|woff2?)$/i;

/** `@import "…"`, `@import url(…)` and `url(…)`. The address is in one of the groups after the first. */
const CSS_ADDRESS =
  /(@import\s+)?url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** Everything embedded in one page ends up in memory, so a page has to do without what exceeds this. */
const MAX_PAGE_BYTES = 50 * 1024 * 1024;
/** The least that each use of a file counts, so that styles importing styles many times over come to an end. */
const MIN_FILE_BYTES = 16 * 1024;
/** A file that is slow to read must not hold the page back. */
const READ_TIMEOUT_MS = 10_000;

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

function once<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (key) => {
    const result = known.get(key) ?? load(key);
    known.set(key, result);
    return result;
  };
}

async function replaceAddresses(css: string, replace: (match: RegExpMatchArray) => Promise<string>): Promise<string> {
  const matches = [...css.matchAll(CSS_ADDRESS)];
  const replacements = await Promise.all(matches.map(replace));
  let result = '';
  let end = 0;
  matches.forEach((match, index) => {
    result += css.slice(end, match.index) + replacements[index];
    end = (match.index ?? 0) + match[0].length;
  });
  return result + css.slice(end);
}

/**
 * Give a page that was opened from the file list its own styles, pictures, fonts and scripts.
 *
 * The file list knows a file only as a project reference. Such a page has no address on
 * the disk that its relative files could be found from, so they are read through the same
 * kind of reference and put into the page as data URLs. Only the address changes: `defer`,
 * `media` or `type="module"` keep their meaning.
 *
 * The page is shown without a file that lies outside the project folder, that is too large
 * or slow, or that is not of the kind the element is for. The scripts of a page can read
 * what is embedded in it, so an `<img>` must not bring in just any file of the project.
 */
export async function embedProjectFiles(html: string, page: ProjectFileRef, projectId: string): Promise<EmbeddedPage> {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const from = page.relative_path;
  const addresses: EmbeddedPage['addresses'] = new Map();
  let room = MAX_PAGE_BYTES;
  let changed = false;

  const fileAt = (path: string): ProjectFileRef => ({ kind: 'project', pe_id: page.pe_id, relative_path: path });
  const sizeOf = once(async (path) => (await ipcBridge.fs.getContentMetadata.invoke({ file: fileAt(path) })).size);
  const textOf = once((path) => ipcBridge.fs.readContent.invoke({ file: fileAt(path), encoding: 'utf8' }));
  const dataUrlOf = once((path) => ipcBridge.fs.readContent.invoke({ file: fileAt(path), encoding: 'dataurl' }));

  // The Host follows a link in the project when it reads, even out of the project folder. It
  // does compare real paths when asked which project file a path on the disk belongs to.
  const rootOf = once(async (peId) => {
    const project = await ipcBridge.project.get.invoke({ project_id: projectId });
    const root = project.explorer.entries.find((entry) => entry.pe_id === peId);
    if (!root) throw new Error('The page is not in this project');
    return root.display_path;
  });
  const realPathOf = once(async (path) => {
    const file = localFileRef(`${await rootOf(page.pe_id)}/${path}`);
    const real = (await ipcBridge.project.resolveRef.invoke({ project_id: projectId, file })).file;
    if (real.kind !== 'project' || real.pe_id !== page.pe_id) throw new Error('The file is not in this folder');
    return real.relative_path;
  });

  const read = async (path: string, type: RegExp, load: (path: string) => Promise<string>): Promise<string> => {
    const realPath = await realPathOf(path);
    if (!type.test(realPath)) throw new Error('The file is not what its name says');
    const size = Math.max(await sizeOf(realPath), MIN_FILE_BYTES);
    if (size > room) throw new Error('The page has no room for this file');
    room -= size;
    return load(realPath);
  };
  const locate = (base: string, address: string | null | undefined, type: RegExp): string | undefined => {
    const path = resolveProjectPath(base, address ?? '');
    return path && type.test(path) ? path : undefined;
  };

  const embedInCss = (css: string, base: string, importers: string[]): Promise<string> =>
    replaceAddresses(css, async (match) => {
      const address = match.slice(2).find((group) => group !== undefined) ?? '';
      const isImport = /^@import/i.test(match[0]);
      const path = locate(base, address, isImport ? STYLE : PICTURE_OR_FONT);
      if (!path || importers.includes(path)) return match[0];
      try {
        const url = await (isImport ? styleUrl(path, importers) : read(path, PICTURE_OR_FONT, dataUrlOf));
        if (!importers.length) addresses.set(url, address);
        return isImport ? `@import url("${url}")` : match[0].replace(address, () => url);
      } catch {
        return match[0];
      }
    });
  const styleUrl = async (path: string, importers: string[]): Promise<string> => {
    const css = await embedInCss(await read(path, STYLE, textOf), path, [...importers, path]);
    return `data:text/css;charset=utf-8,${encodeURIComponent(css)}`;
  };

  const tasks: Promise<void>[] = [];
  const embed = (tag: string, attribute: string, type: RegExp, load: (path: string) => Promise<string>) => {
    for (const element of parsed.querySelectorAll(`${tag}[${attribute}]`)) {
      const address = element.getAttribute(attribute) ?? '';
      const path = locate(from, address, type);
      if (!path) continue;
      tasks.push(
        load(path).then((url) => {
          element.setAttribute(attribute, url);
          addresses.set(url, address);
          changed = true;
        })
      );
    }
  };
  embed('link', 'href', STYLE, (path) => styleUrl(path, []));
  embed('script', 'src', SCRIPT, (path) => read(path, SCRIPT, dataUrlOf));
  embed('img', 'src', PICTURE, (path) => read(path, PICTURE, dataUrlOf));

  for (const element of parsed.querySelectorAll('style, [style]')) {
    const isSheet = element.localName === 'style';
    const css = (isSheet ? element.textContent : element.getAttribute('style')) ?? '';
    tasks.push(
      embedInCss(css, from, []).then((embedded) => {
        if (embedded === css) return;
        if (isSheet) element.textContent = embedded;
        else element.setAttribute('style', embedded);
        changed = true;
      })
    );
  }

  // The browser would prefer these over the embedded picture and then fail to load them.
  for (const element of parsed.querySelectorAll('img[srcset], picture > source[srcset]')) {
    if (!locate(from, element.getAttribute('srcset')?.trim().split(/[\s,]/)[0], PICTURE)) continue;
    if (element.localName === 'img') element.removeAttribute('srcset');
    else element.remove();
    changed = true;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, READ_TIMEOUT_MS);
  });
  await Promise.race([Promise.allSettled(tasks), timeout]);
  clearTimeout(timer);

  if (!changed) return { html, addresses };
  const doctype = parsed.doctype ? new XMLSerializer().serializeToString(parsed.doctype) : '';
  return { html: doctype + parsed.documentElement.outerHTML, addresses };
}

/** Put the addresses from the source back into a part of an embedded page. */
export function restoreAddresses(html: string, addresses: EmbeddedPage['addresses']): string {
  let restored = html;
  for (const [url, address] of addresses) restored = restored.split(url).join(address);
  return restored;
}
