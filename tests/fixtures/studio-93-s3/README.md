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

`acp-native.json` holds what the real ACP and a released worker answered, for
`acpReplies.test.ts`. The examples above are written by hand from the contract. These
replies show what they do not: a card ID longer than native keeps, the hash native's
own records carry instead of it, and running records without an `end`.

- ACP: `bf565a8` (head of aelix-acp PR #94, not merged when captured)
- Worker: aelix 0.1.1, `b7859fbc435aab71405cb98ac46942fa57cf469b`
- `captureAcp.py` regenerates it with ACP's own native test setup, which uses a scripted
  local model and a temporary HOME. Its header has the command. Run `bun run format`
  afterwards, and update the versions here. The IDs differ on every run.

`realHost.ts` runs two real Studio windows (`realHostWindow.ts`: the product's transport,
driver and reducer, each on its own socket) against the real Host, ACP and worker. The
model is scripted. Everything runs in a temporary HOME, and the run fails if the account's
own Studio profile changes.

```sh
bun tests/fixtures/studio-93-s3/realHost.ts \
  /path/to/aelix-studio-host /path/to/aelix-acp/src \
  /path/to/native/bin/python /path/to/native/bin/aelix
```

It needs a Host with aelix-studio-host #73, an ACP with aelix-acp #92 to #94 and a worker
from aelix 0.1.1 on. It covers a chat opened before its runtime is up, child approvals with
a lost socket and a lost reply, a stop that is refused while a command runs, a steer with a
lost reply, a stop from the other window, one wake for both windows, a restart with a
question still open, and logs without private text. Only one window is told about the
restart; the other one has to notice it by the new worker's first output. Each step is
printed, and the run ends with `S3 PASSED`. `KEEP_S3_ROOT=1` keeps the temporary folder
with the Host's log.
