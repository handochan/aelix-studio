import fs from 'node:fs';
import path from 'node:path';
import { isWithin } from './studioHome.mjs';

const CACHE_FILE = /^(.+?)\.[a-z]+-\d+(?:\.opt-\d+)?\.pyc$/i;

function resolved(candidate) {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/**
 * List the cache files that Python wrote under a PYTHONPYCACHEPREFIX for sources inside `roots`.
 * The prefix mirrors each source directory without its root or drive, and the source may have
 * been imported through a link, so each candidate source is resolved before the containment check.
 */
export function bytecodeFor(prefix, roots) {
  if (!prefix || !fs.existsSync(prefix)) return [];
  const owners = roots.flatMap((root) => [path.resolve(root), resolved(root)]);
  const drives = [...new Set([prefix, ...roots].map((value) => path.parse(path.resolve(value)).root))];
  const found = [];
  for (const entry of fs.readdirSync(prefix, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.pyc')) continue;
    const cached = path.join(entry.parentPath, entry.name);
    const mirrored = path.relative(prefix, entry.parentPath);
    const source = (CACHE_FILE.exec(entry.name)?.[1] ?? '') + '.py';
    const inside = drives.some((drive) => {
      const directory = path.join(drive, mirrored);
      return [path.join(directory, source), directory].some((candidate) =>
        owners.some((owner) => isWithin(owner, candidate) || isWithin(owner, resolved(candidate)))
      );
    });
    if (inside) found.push(cached);
  }
  return found.sort();
}
