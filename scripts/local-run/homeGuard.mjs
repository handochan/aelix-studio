import fs from 'node:fs';
import { assertStudioHomeUnchanged, snapshotStudioHome } from './isolation.mjs';

const [action, snapshot] = process.argv.slice(2);
if (process.env.CI !== '1' && process.env.CI !== 'true') {
  if (action === 'before') {
    fs.writeFileSync(snapshot, JSON.stringify([...snapshotStudioHome()]), { mode: 0o600 });
  } else if (action === 'after') {
    assertStudioHomeUnchanged(new Map(JSON.parse(fs.readFileSync(snapshot, 'utf8'))), snapshotStudioHome());
  } else {
    throw new Error('Expected before or after and a scratch snapshot path');
  }
}
