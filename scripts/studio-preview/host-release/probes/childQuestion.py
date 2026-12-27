"""Let a delegated child of the prepared native runtime ask for approval, with a loopback model.

Native loads packages of its optional `tui` extra when a child asks. If the bundle lacks one of
them, the child's run ends in an error and no question reaches the host.
"""
import argparse
import asyncio
import json
from pathlib import Path
import sys
import tempfile

PREVIEW = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PREVIEW), str(PREVIEW / 'fixtures')]
from loopback import ToolFixture
from prepare import OUTPUT, venv_path

PROFILE = '---\nname: writer\ndescription: Synthetic approval probe\ntools: [write]\n---\nFollow the synthetic task.\n'
TIMEOUT = 120


class Delegation(ToolFixture):
    """The parent's model delegates, the child's model writes a file, then both answer in plain text."""

    def __init__(self, root):
        super().__init__(root)
        self.written = root / 'workspace/approved.txt'
        self.calls = [('agent', {'profile': 'writer', 'task': 'Write the file'}),
                      ('write', {'path': str(self.written), 'content': 'approved'})]

    @property
    def next_tool(self):
        return self.calls.pop(0) if self.calls else None

    @next_tool.setter
    def next_tool(self, _used):
        """The base class clears a call after its use. Here it has already left the list."""


async def probe(native, root):
    """Answer the child's one question with yes. Raise if it never asks or writes without the answer."""
    fixture = Delegation(root)
    await fixture.start()
    (root / 'agent/agents').mkdir()
    (root / 'agent/agents/writer.md').write_text(PROFILE, encoding='utf-8')
    process = await asyncio.create_subprocess_exec(
        *native, '--mode', 'rpc', '--offline', '--no-extensions', '--permission-mode', 'default', '--agents',
        '--no-session',  # A session would leave a lock file in the account's cache folder, whatever HOME says.
        cwd=root / 'workspace', env=dict(fixture.env, CFFIXED_USER_HOME=fixture.env['HOME'], PYTHONDONTWRITEBYTECODE='1'),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=1 << 22)

    def send(**frame):
        process.stdin.write((json.dumps(frame) + '\n').encode())

    asked, result = [], 'The parent did not finish its delegation'
    try:
        send(id='host', type='aelix_control', method='ui/enable', params={'enabled': True, 'childApprovals': True})
        send(id='turn', type='prompt', message='Delegate the file')
        async with asyncio.timeout(TIMEOUT):
            async for line in process.stdout:
                event = json.loads(line)
                if event['type'] == 'response' and event.get('success') is not True:
                    raise RuntimeError(f"Native refused the request {event.get('id')}: {event.get('error')}")
                if event['type'] == 'extension_ui_request' and event.get('method') == 'childApproval':
                    if fixture.written.exists():
                        raise AssertionError('The child wrote its file before the answer')
                    asked.append(event['tool']['name'])
                    send(type='extension_ui_response', id=event['id'], value='yes')
                elif event['type'] == 'tool_execution_end' and event['tool_name'] == 'agent':
                    result = event['result']['content'][0]['text'].partition('\n')[0]
                elif event['type'] == 'agent_end':
                    break
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), 20)
        except TimeoutError:
            process.kill()
            await process.wait()
        await fixture.close()
    if asked != ['write'] or not fixture.written.exists():
        raise AssertionError(f'Questions from the child: {asked}, file written: {fixture.written.exists()}. {result}')


def main(runtime):
    native = [str(venv_path(runtime, 'native')), '-I', '-B', '-X', 'utf8', '-m', 'aelix_coding_agent']
    with tempfile.TemporaryDirectory(prefix='studio-child-question-', ignore_cleanup_errors=True) as temporary:
        asyncio.run(probe(native, Path(temporary).resolve()))
    print('A delegated child asked for approval and waited for the answer')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', type=Path, default=OUTPUT)
    main(parser.parse_args().runtime.resolve())
