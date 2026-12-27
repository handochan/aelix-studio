/** Check that the release notes and user guides of this version are ready to publish. */
import fs from 'node:fs';
import path from 'node:path';

const guides = 'docs/guides/studio';
const linkedFile = /https:\/\/github\.com\/handochan\/aelix-studio\/blob\/main\/([^)#\s]+)/g;
// An unfinished block has the word PENDING in its comments and a heading that readers would see.
const unfinished = /PENDING|^#{1,6} +(?:Pending|병합 대기)/m;

/** List everything that must be finished before this version is tagged. */
export function releaseProblems(directory, tag) {
  const read = (file) => {
    const absolute = path.join(directory, file);
    return fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : '';
  };
  const version = JSON.parse(read('package.json')).version;
  const notes = `docs/releases/v${version}.md`;
  const problems = [];
  if (tag !== undefined && tag !== `v${version}`) problems.push(`The tag ${tag} is not v${version} from package.json`);

  const linked = [...read(notes).matchAll(linkedFile)].map(([, file]) => file);
  for (const file of new Set([notes, `${guides}/install.md`, ...linked]))
    if (!read(file).trim()) problems.push(`Missing or empty: ${file}`);

  const pages = fs.existsSync(path.join(directory, guides)) ? fs.readdirSync(path.join(directory, guides)) : [];
  for (const file of [notes, ...pages.map((name) => `${guides}/${name}`)])
    if (unfinished.test(read(file))) problems.push(`Unfinished pending section: ${file}`);
  return problems;
}

if (process.argv[1] === import.meta.filename) {
  const rehearsal = process.argv.includes('--rehearse');
  const problems = releaseProblems(process.cwd(), rehearsal ? undefined : process.env.GITHUB_REF_NAME);
  for (const problem of problems) console.log(`::${rehearsal ? 'warning' : 'error'}::${problem}`);
  if (problems.length && rehearsal) console.log('A tag build would stop here.');
  if (problems.length && !rehearsal) process.exit(1);
}
