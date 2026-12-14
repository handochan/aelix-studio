/**
 * Real-home guard for shell launchers:
 *   node homeGuard.mjs before <snapshot>
 *   node homeGuard.mjs after <snapshot> <scratch root>...
 */
import fs from 'node:fs';
import { assertStudioHomeUnchanged, hostedRunner, snapshotStudioHome } from './studioHome.mjs';

const [action, snapshot, ...roots] = process.argv.slice(2);
if (!hostedRunner()) {
  if (action === 'before' && snapshot) {
    fs.writeFileSync(snapshot, JSON.stringify(snapshotStudioHome()), { mode: 0o600 });
  } else if (action === 'after' && snapshot) {
    assertStudioHomeUnchanged(JSON.parse(fs.readFileSync(snapshot, 'utf8')), snapshotStudioHome(), { roots });
  } else {
    throw new Error('Expected `before <snapshot>` or `after <snapshot> <scratch root>...`');
  }
}
