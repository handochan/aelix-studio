"""Exercise session rules and first-turn compaction through a source-built Studio host and real ACP."""

import argparse
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread
import time
import urllib.request


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/studio-preview'))
from localHome import guard_studio_home, isolated_environment
ASSISTANT_RULES = "Always answer as the quarterly report assistant."
# While the marker file exists, the adapter hides that it takes the rules beside
# the conversation. The host then puts them in front of the first prompt, as it
# did for every session before Studio #182.
ACP_ENTRY = """
import os
import sys

sys.path.insert(0, sys.argv.pop(1))
earlier_release = os.path.exists(sys.argv.pop(1))
from aelix_acp import server

dispatch = server.Server.dispatch_request


async def dispatch_request(self, method, params, **kwargs):
    result = await dispatch(self, method, params, **kwargs)
    if method == "initialize" and earlier_release:
        result["agentCapabilities"]["_meta"].pop("aelix/sessionInstructions", None)
    return result


server.Server.dispatch_request = dispatch_request
server.main()
"""
# The row of one session in the CLI's /resume and `aelix -r` pickers, without its age.
CLI_LABEL = """
import asyncio
import sys
import time

from aelix_agent_core.session.fs import LocalFileSystem
from aelix_agent_core.session.jsonl_storage import load_jsonl_session_metadata
from aelix_coding_agent.cli.session_labels import session_choice_label

session = asyncio.run(load_jsonl_session_metadata(LocalFileSystem(), sys.argv[1]))
print(session_choice_label(session, time.time(), width=400).split(maxsplit=1)[1])
"""


def checkout_head(source):
    status = subprocess.check_output(["git", "status", "--porcelain"], cwd=source, text=True)
    if status:
        raise ValueError(f"Expected a clean source checkout at {source}")
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()


@contextlib.contextmanager
def loopback_provider():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(request)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, finish in (({"role": "assistant", "content": "Fixture reply"}, None), ({}, "stop")):
                chunk = {
                    "id": "fixture", "object": "chat.completion.chunk", "created": 0,
                    "model": request["model"],
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                }
                if finish:
                    chunk["usage"] = {"prompt_tokens": 23, "completion_tokens": 3, "total_tokens": 26}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port, requests
        finally:
            server.shutdown()
            thread.join()


@contextlib.contextmanager
def start_host(host, runtime, sandbox, provider_port):
    for name in ("home", "agent", "extensions"):
        (sandbox / name).mkdir()
    model = {"id": "one", "name": "Fixture", "reasoning": False, "input": ["text"],
             "contextWindow": 32768, "maxTokens": 1024}
    (sandbox / "agent/models.json").write_text(json.dumps({"providers": {"fixture": {
        "baseUrl": f"http://127.0.0.1:{provider_port}/v1", "api": "openai-completions",
        "apiKey": "synthetic-fixture", "models": [model],
    }}}))
    settings = sandbox / "agent/settings.json"
    settings.write_text(json.dumps({"defaultProvider": "fixture", "defaultModel": "one"}))
    env = {key: os.environ[key] for key in ("PATH", "TMPDIR", "SYSTEMROOT", "WINDIR") if key in os.environ}
    env.update(
        # On macOS some APIs read the home directory from CFFIXED_USER_HOME only.
        HOME=str(sandbox / "home"), USERPROFILE=str(sandbox / "home"), CFFIXED_USER_HOME=str(sandbox / "home"),
        PYTHONDONTWRITEBYTECODE="1",
        AELIX_CODING_AGENT_DIR=str(sandbox / "agent"),
        AELIX_CODING_AGENT_SESSION_DIR=str(sandbox / "sessions"), AELIX_SETTINGS_PATH=str(settings),
        AIONUI_BUNDLED_MANAGED_RESOURCES=str(runtime / "aioncore/managed-resources"),
        AIONUI_EXTENSIONS_PATH=str(sandbox / "extensions"),
        AIONUI_EXTENSION_STATES_FILE=str(sandbox / "extension-states.json"),
    )
    log = sandbox / "host.log"
    with log.open("w") as output:
        env = isolated_environment(sandbox, env)
        process = subprocess.Popen(
            [host, "--local", "--port", "0", "--data-dir", sandbox / "data",
             "--managed-resources-mode", "bundled"], cwd=sandbox, env=env,
            stdout=output, stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                contents = log.read_text()
                if process.poll() is not None:
                    raise RuntimeError(contents[-3000:])
                if "AIONCORE_READY" in contents:
                    port = next(json.loads(line.partition(" ")[2])["port"] for line in contents.splitlines()
                                if line.startswith("AIONCORE_LISTENING "))
                    break
                time.sleep(0.05)
            else:
                raise TimeoutError(contents[-3000:])

            def api(route, method="GET", payload=None):
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}{route}", method=method,
                    data=json.dumps(payload).encode() if payload is not None else None,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=60) as response:
                    value = json.load(response)
                    return value.get("data", value) if isinstance(value, dict) else value

            yield api
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=25)


def send_and_wait(api, conversation, text):
    route = f"/api/conversations/{conversation}"
    api(f"{route}/messages", "POST", {"content": text})
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if api(route)["runtime"]["state"] == "idle":
            return api(f"{route}/messages?limit=100")["items"]
        time.sleep(0.05)
    raise TimeoutError(f"Conversation {conversation} did not become idle")


def compact_updates(messages):
    return [item["content"]["_meta"]["aelix/compaction"] for item in messages
            if item["type"] == "acp_tool_call" and "aelix/compaction" in item["content"].get("_meta", {})]


def model_input(request):
    """The system prompt and the user messages of one provider request."""
    texts = {"system": [], "user": []}
    for message in request["messages"]:
        role = "system" if message["role"] == "developer" else message["role"]
        content = message.get("content") or ""
        if not isinstance(content, str):
            content = "\n".join(block.get("text", "") for block in content)
        texts.setdefault(role, []).append(content)
    return "\n".join(texts["system"]), texts["user"]


def shown_prompts(messages):
    return [item["content"]["content"] for item in messages
            if item["type"] == "text" and item["position"] == "right"]


def verify_cases(api, runtime, adapter, sandbox, requests, contract):
    native_bin = runtime / "native" / ("Scripts" if os.name == "nt" else "bin")

    def executable(name):
        return str(native_bin / (name + (".exe" if os.name == "nt" else "")))

    name = "Compact before rules fixture"
    entry, earlier_release = sandbox / "acp-entry.py", sandbox / "earlier-release.marker"
    entry.write_text(ACP_ENTRY)
    api("/api/agents/custom", "POST", {
        "name": name, "command": executable("python"),
        "args": ["-B", str(entry), str(adapter / "src"), str(earlier_release), "--aelix", executable("aelix"),
                 "--state-dir", str(sandbox / "acp")], "env": [], "icon": "C",
    })
    assistant = next(item for item in api("/api/assistants") if item["name"] == name)

    def conversation(label, **extra):
        workspace = sandbox / label
        workspace.mkdir()
        return api("/api/conversations", "POST", {
            "name": label, "assistant": {"id": assistant["id"]},
            "extra": {"workspace": str(workspace), "custom_workspace": True, **extra},
        })

    def acp_session(label, column="id"):
        with contextlib.closing(sqlite3.connect(sandbox / "acp/sessions.sqlite3")) as db:
            row, = db.execute(f"SELECT {column} FROM sessions WHERE cwd=?", (str((sandbox / label).resolve()),))
        return row[0]

    def stored_prompts(label):
        """The user messages in the session file that native shares with the CLI."""
        entries = map(json.loads, Path(acp_session(label, "file")).read_text(encoding="utf-8").splitlines())
        messages = [entry["message"] for entry in entries if entry["type"] == "message"]
        return ["".join(block.get("text", "") for block in message["content"])
                for message in messages if message["role"] == "user"]

    def cli_label(label):
        return subprocess.check_output([executable("python"), "-B", "-c", CLI_LABEL, acp_session(label, "file")],
                                       text=True, encoding="utf-8", cwd=sandbox).strip()

    def reopen(conversation_id):
        """Restart the runtime, so that the host loads the session and replays its transcript."""
        api(f"/api/conversations/{conversation_id}/runtime/restart", "POST")
        api(f"/api/conversations/{conversation_id}/runtime/ensure", "POST", {})
        return api(f"/api/conversations/{conversation_id}/messages?limit=100")["items"]

    def rules_in(system):
        """The rules block of a system prompt, which must hold exactly one."""
        assert system.count(contract["rulesOpening"]) == 1, "The model did not receive the rules exactly once"
        return system.partition(contract["rulesOpening"])[2].partition(contract["rulesClosing"])[0]

    for label, restart in (("leading-command", False), ("restart-after-command", True)):
        leading = conversation(label, preset_context=ASSISTANT_RULES)
        skills = leading["extra"]["skills"]
        assert skills, "The leading command case needs pending host-generated rules"
        conversation_id = leading["id"]
        before = len(requests)
        messages = send_and_wait(api, conversation_id, contract["command"])
        assert len(requests) - before == contract["providerRequestsForCommand"], "A leading /compact reached the provider"
        assert compact_updates(messages) == [{"reason": "manual", "state": "failed"}], (
            "The empty native session should attempt compaction and report no compactable history"
        )
        session_id = acp_session(label)
        restart_route = f"/api/conversations/{conversation_id}/runtime/restart"
        if restart:
            api(restart_route, "POST")
            assert acp_session(label) == session_id
        send_and_wait(api, conversation_id, contract["nextPrompt"])
        assert len(requests) == before + 1
        system, prompts = model_input(requests[-1])
        rules = rules_in(system)
        assert rules.startswith(ASSISTANT_RULES + "\n"), "The rules of the assistant are missing"
        assert all(f"- **{skill}**: " in rules for skill in skills), "The rules lack a skill of the conversation"
        assert prompts == [contract["nextPrompt"]]
        if restart:
            api(restart_route, "POST")
            assert acp_session(label) == session_id
        followup = "Continue after the rules were delivered"
        send_and_wait(api, conversation_id, followup)
        assert len(requests) == before + 2
        system, prompts = model_input(requests[-1])
        assert rules_in(system) == rules
        assert prompts == [contract["nextPrompt"], followup]
        # Native stores, and the CLI and a replay show, only what the user sent.
        assert stored_prompts(label) == [contract["nextPrompt"], followup]
        assert cli_label(label) == contract["nextPrompt"]
        # The replay order of the adapter's own "/compact" is not part of this contract.
        shown = sorted(shown_prompts(reopen(conversation_id)))
        assert shown == sorted([contract["command"], contract["nextPrompt"], followup])

    pasted = conversation("pasted-example", exclude_auto_inject_skills=skills)
    assert not pasted["extra"]["skills"], "The pasted input should carry only the user's rules-shaped text"
    before = len(requests)
    messages = send_and_wait(api, pasted["id"], contract["pasted"])
    assert len(requests) - before == contract["providerRequestsForPaste"]
    system, prompts = model_input(requests[-1])
    assert contract["rulesOpening"] not in system
    assert prompts == [contract["pasted"]]
    assert not compact_updates(messages), "Pasted example unexpectedly entered native compaction"
    assert shown_prompts(reopen(pasted["id"])) == [contract["pasted"]]

    # A session whose first prompt still has the rules in front.
    label, first = "earlier-release", "Compare the two quarterly reports"
    earlier_release.touch()
    earlier = conversation(label, preset_context=ASSISTANT_RULES)
    send_and_wait(api, earlier["id"], first)
    stored, = stored_prompts(label)
    assert stored.startswith(contract["rulesOpening"]) and stored.endswith(contract["rulesClosing"] + "\n\n" + first), (
        "The earlier release should have put the rules in front of the first prompt"
    )
    assert cli_label(label).startswith(contract["rulesOpening"].strip())
    # The user asks about that text, which an earlier display showed.
    question = stored + "\n\nWhy did you show me this?"
    send_and_wait(api, earlier["id"], question)
    for _ in range(2):
        assert shown_prompts(reopen(earlier["id"])) == [first, question]
        earlier_release.unlink(missing_ok=True)
    send_and_wait(api, earlier["id"], "Continue in this release")
    system, prompts = model_input(requests[-1])
    assert rules_in(system) == rules
    assert prompts == stored_prompts(label) == [stored, question, "Continue in this release"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True, type=Path, help="Host binary to run")
    parser.add_argument("--host-source", required=True, type=Path,
                        help="Clean host checkout to record independently of --host")
    parser.add_argument("--runtime", required=True, type=Path, help="Prepared Studio runtime for the native pin")
    parser.add_argument("--acp-source", required=True, type=Path, help="Clean ACP feature-branch checkout")
    args = parser.parse_args()
    host, runtime, adapter = (path.resolve() for path in (args.host, args.runtime, args.acp_source))
    host_checkout_head, acp_head = checkout_head(args.host_source), checkout_head(adapter)
    host_binary_digest = hashlib.sha256(host.read_bytes()).hexdigest()
    baseline = json.loads((ROOT / "scripts/studio-preview/baseline.json").read_text())
    native_pin = baseline["native"]["sourceTag"]["commit"]
    receipt = json.loads((runtime / "receipt.json").read_text())
    assert receipt["native"]["sourceTag"]["commit"] == native_pin, "Prepared native runtime differs from the Studio pin"
    contract = json.loads((ROOT / "tests/fixtures/aelix-context-controls.json").read_text())["firstCompactBeforeRules"]
    with tempfile.TemporaryDirectory(prefix="studio-compact-rules-") as directory, guard_studio_home(roots=[directory]), loopback_provider() as provider:
        sandbox = Path(directory)
        port, requests = provider
        with start_host(host, runtime, sandbox, port) as api:
            verify_cases(api, runtime, adapter, sandbox, requests, contract)
    print(json.dumps({"providedHostCheckoutSha": host_checkout_head, "hostBinarySha256": host_binary_digest,
                      "hostBinaryBuildProvenance": "unverified", "acp": acp_head, "native": native_pin,
                      "passed": ["firstCompactBeforeRules", "rulesBesideTheConversation",
                                 "rulesSurviveRuntimeRestart", "nativeStoresOnlyTheUsersPrompts",
                                 "cliLabelIsTheFirstPrompt", "pastedRulesAreOrdinary",
                                 "earlierSessionsShowOnlyTheUsersPrompt"]}))


if __name__ == "__main__":
    main()
