/** Create the one draft of a tag from the staged files, or leave no draft behind. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileReceipt } from './releaseReceipt.mjs';

const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository } = process.env;
const directory = process.argv[2];
assert(tag && repository && directory, 'Use releaseDraft.mjs <staged-dir> in a tag workflow');

const run = (command, ...args) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

/** Drafts are listed only with write access, and GitHub allows several for one tag. */
function releases() {
  const pages = JSON.parse(run('gh', 'api', '--paginate', '--slurp', `repos/${repository}/releases`));
  return pages.flat().filter((release) => release.tag_name === tag);
}

function stop(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

run('git', 'fetch', '--no-tags', 'origin', `refs/tags/${tag}`);
if (run('git', 'rev-parse', 'FETCH_HEAD^{commit}') !== run('git', 'rev-parse', 'HEAD'))
  stop(`The tag ${tag} no longer points to the commit that was built`);

const existing = releases();
if (existing.length)
  stop(
    `A release or draft for ${tag} already exists. Check it, and delete a draft before you run this again: ` +
      existing.map(({ html_url }) => html_url).join(' ')
  );

const staged = fs
  .readdirSync(directory)
  .toSorted()
  .map((name) => fileReceipt(directory, name));
const options = ['--draft', '--verify-tag', '--title', `Aelix Studio ${tag.slice(1)}`];
options.push('--notes-file', `docs/releases/${tag}.md`);
if (tag.includes('-')) options.push('--prerelease');
try {
  const files = staged.map(({ name }) => path.join(directory, name));
  run('gh', 'release', 'create', tag, '-R', repository, ...options, ...files);
  const [draft, ...others] = releases();
  assert(draft?.draft && !others.length, 'Expected exactly one draft');
  const uploaded = draft.assets.map(({ name, size, digest }) => `${name} ${size} ${digest}`);
  assert.deepEqual(
    uploaded.toSorted(),
    staged.map(({ name, bytes, sha256 }) => `${name} ${bytes} sha256:${sha256}`).toSorted()
  );
  console.log(`Created one draft with ${staged.length} files: ${draft.html_url}`);
} catch (error) {
  console.log(error.message);
  // Nothing existed for this tag before, so any draft found now is the incomplete one.
  for (const { id, draft } of releases())
    if (draft) run('gh', 'api', '-X', 'DELETE', `repos/${repository}/releases/${id}`);
  stop(`The draft for ${tag} was incomplete and is deleted. The tag stays. Run the failed job again.`);
}
