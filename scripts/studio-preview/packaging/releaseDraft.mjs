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
const title = `Aelix Studio ${tag.slice(1)}`;
// Only this run uses this title. It marks a draft that is not complete, and it is how the cleanup
// tells the draft of this run from one that somebody else made for the same tag.
const unfinished = 'Uploading, do not publish';
const uploading = `${unfinished} (run ${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT})`;
let ownId;

function run(command, ...args) {
  const stdio = ['ignore', 'pipe', 'inherit'];
  // One release with 20 files is about 40 KB of JSON, so the default limit of 1 MB would end here one day.
  return execFileSync(command, args, { encoding: 'utf8', stdio, maxBuffer: Infinity }).trim();
}

/** Drafts are listed only with write access. GitHub allows several for one tag, and drafts without a tag. */
const releases = () => JSON.parse(run('gh', 'api', '--paginate', '--slurp', api)).flat();
/** A draft that lost its tag is still found by its title. */
function isOfTag({ tag_name, name }) {
  const untagged = !tag_name || tag_name.startsWith('untagged');
  return tag_name === tag || (untagged && (name === title || name?.startsWith(unfinished)));
}

const urls = (found) => found.map(({ html_url }) => html_url).join(' ');

function stop(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

/**
 * For a moment after a change, GitHub can still answer with the state before it. Read again for up to three minutes
 * while the answer shows that, and return the last one for the strict comparison. Any other difference does not wait.
 */
function readCurrent(read, isCurrent) {
  for (const seconds of [1, 2, 4, 8, 15, 30, 60, 60]) {
    const answer = read();
    if (isCurrent(answer)) return answer;
    console.log(`GitHub does not show the latest change yet. Reading again in ${seconds} s.`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
  }
  return read();
}

/** Upload under the temporary title, compare every file, and only then give the draft its real title. */
function createDraft(staged) {
  const options = ['--draft', '--verify-tag', '--title', uploading, '--notes-file', `docs/releases/${tag}.md`];
  const prerelease = tag.includes('-');
  if (prerelease) options.push('--prerelease');
  const files = staged.map(({ name }) => path.join(directory, name));
  run('gh', 'release', 'create', tag, '-R', repository, ...options, ...files);

  const ownOf = (list) => list.find(({ name }) => name === uploading);
  const found = readCurrent(
    () => releases().filter(isOfTag),
    (list) => {
      // A file can be listed before it is complete. Then it has another state, or no digest yet.
      const complete = ownOf(list)?.assets.filter(({ state, digest }) => state === 'uploaded' && digest);
      return staged.every(({ name }) => complete?.some((file) => file.name === name));
    }
  );
  const own = ownOf(found);
  assert(own?.draft, 'The draft of this run is gone or already published');
  ownId = own.id;
  const others = found.filter((release) => release !== own);
  assert(!others.length, `Somebody else made a release or draft for ${tag}: ${urls(others)}`);
  const uploaded = own.assets.map(({ name, size, digest }) => `${name} ${size} ${digest}`);
  const expected = staged.map(({ name, bytes, sha256 }) => `${name} ${bytes} sha256:${sha256}`);
  assert.deepEqual(uploaded.toSorted(), expected.toSorted());

  // GitHub takes the tag away from a draft when an update does not repeat it, so read back what is really there.
  run('gh', 'api', '-X', 'PATCH', `${api}/${own.id}`, '-f', `tag_name=${tag}`, '-f', `name=${title}`);
  const finished = readCurrent(
    () => JSON.parse(run('gh', 'api', `${api}/${own.id}`)),
    ({ name }) => name !== uploading
  );
  const { tag_name, name, draft, html_url } = finished;
  const complete = { tag_name: tag, name: title, draft: true, prerelease };
  assert.deepEqual({ tag_name, name, draft, prerelease: finished.prerelease }, complete);
  console.log(`Created one draft with ${staged.length} files: ${html_url}`);
}

/** Delete the unfinished draft of this run and nothing else. Return what is really left. */
function cleanUp() {
  const own = releases().filter(({ id, name }) => name === uploading || id === ownId);
  const published = own.filter(({ draft }) => !draft);
  if (published.length) return `It was published before it was complete, so files can be missing: ${urls(published)}`;
  if (!own.length) return 'No draft of this run was found. Check the Releases page.';
  for (const { id } of own) run('gh', 'api', '-X', 'DELETE', `${api}/${id}`);
  return 'The draft of this run is deleted. The tag stays.';
}

run('git', 'fetch', '--no-tags', 'origin', `refs/tags/${tag}`);
if (run('git', 'rev-parse', 'FETCH_HEAD^{commit}') !== run('git', 'rev-parse', 'HEAD'))
  stop(`The tag ${tag} no longer points to the commit that was built`);

const existing = releases().filter(isOfTag);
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
