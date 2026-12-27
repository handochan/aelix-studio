# S3 delegated-children examples (Studio #93)

`studio-93-s3-v1.json` is a byte-for-byte copy of the D16 v1 examples frozen by
ACP PR #79, from ACP main
[`2fca8d21b7b02635164274da3bb7e0aa159dc5cc`](https://github.com/handochan/aelix-acp/blob/2fca8d21b7b02635164274da3bb7e0aa159dc5cc/tests/fixtures/studio-93-s3-v1.json)
(the file was last changed there by `e3ca9363`). The implementation contract is
`docs/studio-93-s3-contract.md` at the same commit.

- SHA-256: `e91692d9b87429274493e9060cae0c095397825a2b806c86d0a1a86ddcc8eaa2`
- Refresh only from a merged ACP commit, without touching the ACP checkout:

  ```sh
  git -C <aelix-acp clone> show <sha>:tests/fixtures/studio-93-s3-v1.json \
    > tests/fixtures/studio-93-s3/studio-93-s3-v1.json
  ```

  Then update the SHA and hash above and in `index.ts`. The formatter ignores the
  file so the copy stays exact.

`index.ts` loads the file, expands `$fixture`, `$textRun` and `$utf8Fill` the way
ACP's structural test does, and replays a trace's Host-to-Studio frames through
the renderer reducer (`tests/unit/runtime/childRecords/`). A steer, stop, lookup or
answer in a trace stands for the user's click: the reducer decides whether it is
sent, and a request it does not send is listed in `unsolicited`.

`host.ts` is a fake Host for the DOM tests (`tests/unit/runtime/childRecords/ui/`). It
answers at once with rows and events taken from the same examples, and a test changes
what it lists, replies and delivers.
