import fs from 'node:fs';
import path from 'node:path';
import { digest } from './provider.mjs';

const launcher = path.join(import.meta.dirname, 'acceptanceRuntime.py');

/**
 * Mirror the bundled runtime with the acceptance launcher in place of its own. Studio starts the
 * runtime that `AELIX_STUDIO_RUNTIME` names as its builtin Aelix, and the Host offers the relay
 * to no other agent.
 */
export function prepareRuntime({ bundle, directory, acpArguments, environment }) {
  fs.mkdirSync(directory);
  const links = [];
  for (const name of fs.readdirSync(bundle)) {
    if (name === 'launch.py' || name === 'manifest.json') continue;
    const source = path.join(bundle, name);
    const target = path.join(directory, name);
    if (fs.statSync(source).isDirectory()) {
      // Windows needs no privilege for a junction. Other systems ignore the type.
      fs.symlinkSync(source, target, 'junction');
      links.push(target);
    } else fs.copyFileSync(source, target);
  }
  const code = fs.readFileSync(launcher);
  fs.writeFileSync(path.join(directory, 'launch.py'), code);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
  manifest.recipeSha256['launch.py'] = digest(code).sha256;
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(directory, 'acceptance.json'), JSON.stringify({ bundle, acpArguments, environment }));
  return {
    /** Unlink the bundle's directories, so that removing the profile cannot reach into them. */
    detach: () => links.splice(0).forEach((link) => fs.unlinkSync(link)),
  };
}
