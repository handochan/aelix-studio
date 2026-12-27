/** Create the one draft of a tag from the staged files, or leave no draft of this run behind. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileReceipt } from './releaseReceipt.mjs';

const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
const directory = process.argv[2];
assert(tag && repository && GITHUB_RUN_ID && directory, 'Use releaseDraft.mjs <staged-dir> in a tag workflow');
const api = `repos/${repository}/releases`;
// Only this run uses this title. It marks a draft that is not complete, and it is how the cleanup
// tells the draft of this run from one that somebody else made for the same tag.
const uploading = `Uploading, do not publish (run ${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT})`;
let ownId;

function run(command, ...args) {
  const stdio = ['ignore', 'pipe', 'inherit'];
  // One release with 20 files is about 40 KB of JSON, so the default limit of 1 MB would end here one day.
  return execFileSync(command, args, { encoding: 'utf8', stdio, maxBuffer: Infinity }).trim();
}

/** Drafts are listed only with write access, and GitHub allows several for one tag. */
function releases() {
  const pages = JSON.parse(run('gh', 'api', '--paginate', '--slurp', api));
  return pages.flat().filter((release) => release.tag_name === tag);
}

const urls = (found) => found.map(({ html_url }) => html_url).join(' ');

function stop(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

/** Upload under the temporary title, compare every file, and only then give the draft its real title. */
function createDraft(staged) {
  const options = ['--draft', '--verify-tag', '--title', uploading, '--notes-file', `docs/releases/${tag}.md`];
  if (tag.includes('-')) options.push('--prerelease');
  const files = staged.map(({ name }) => path.join(directory, name));
  run('gh', 'release', 'create', tag, '-R', repository, ...options, ...files);

  const found = releases();
  const own = found.find(({ name }) => name === uploading);
  assert(own?.draft, 'The draft of this run is gone or already published');
  ownId = own.id;
  const others = found.filter((release) => release !== own);
  assert(!others.length, `Somebody else made a release or draft for ${tag}: ${urls(others)}`);
  const uploaded = own.assets.map(({ name, size, digest }) => `${name} ${size} ${digest}`);
  const expected = staged.map(({ name, bytes, sha256 }) => `${name} ${bytes} sha256:${sha256}`);
  assert.deepEqual(uploaded.toSorted(), expected.toSorted());

  run('gh', 'api', '-X', 'PATCH', `${api}/${own.id}`, '-f', `name=Aelix Studio ${tag.slice(1)}`);
  console.log(`Created one draft with ${staged.length} files: ${own.html_url}`);
}

/** Delete the unfinished draft of this run and nothing else. Return what is really left. */
function cleanUp() {
  const own = releases().filter(({ id, name }) => name === uploading || id === ownId);
  const published = own.filter(({ draft }) => !draft);
  if (published.length) return `It was published before it was complete, so files can be missing: ${urls(published)}`;
  for (const { id } of own) run('gh', 'api', '-X', 'DELETE', `${api}/${id}`);
  return `${own.length ? 'The draft of this run is deleted' : 'This run left no draft'}. The tag stays.`;
}

run('git', 'fetch', '--no-tags', 'origin', `refs/tags/${tag}`);
if (run('git', 'rev-parse', 'FETCH_HEAD^{commit}') !== run('git', 'rev-parse', 'HEAD'))
  stop(`The tag ${tag} no longer points to the commit that was built`);

const existing = releases();
if (existing.length)
  stop(
    `A release or draft for ${tag} already exists. Check it, and delete a draft before you run this again: ` +
      urls(existing)
  );

const names = fs.readdirSync(directory).toSorted();
const staged = names.map((name) => fileReceipt(directory, name));
try {
  createDraft(staged);
} catch (error) {
  console.log(error.message);
  let left = `Look for the draft "${uploading}" on the Releases page and delete it by hand.`;
  try {
    left = cleanUp();
  } catch (failure) {
    console.log(failure.message);
  }
  stop(`No complete draft for ${tag}. ${left}`);
}
