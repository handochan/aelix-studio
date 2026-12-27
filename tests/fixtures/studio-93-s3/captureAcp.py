"""Regenerate acp-native.json: what the real ACP and a released worker answer on the S3 surface.

It reuses ACP's own native test setup: a scripted local model and a temporary HOME, so it needs
no provider, account or network. Run it with the Python that has the pinned native installed:
    PYTHONPATH=<aelix-acp>/src:<aelix-acp>/tests AELIX_ACP_TEST_AELIX=<that aelix> \
        python captureAcp.py acp-native.json
"""

import asyncio
import json
import sys
import unittest
from pathlib import Path

import test_native_child_relay as acp

OUTPUT = Path(sys.argv[1]).resolve()
Base = acp.NativeChildRelayTests


class Capture(Base):
    vars().update({name: None for name in dir(Base) if name.startswith("test_")})

    def call(self, name, arguments, *, call_id=None):
        """The parent's `agent` calls get IDs longer than native keeps, as some providers' are."""
        delta, stop = super().call(name, arguments, call_id=call_id)
        if name == "agent":
            delta["tool_calls"][0]["id"] = f"call_{self.calls}_" + "Provider/Id+" * 30
        return delta, stop

    def key(self):
        return f"019aa111-0000-7000-8000-{next(self.keys):012x}"

    async def ask(self, name, payload):
        """Send one relay request and record its reply, or its safe error."""
        try:
            reply = {"result": await self.relay(name, payload, timeout=120)}
        except RuntimeError as failure:
            reply = {"error": json.loads(str(failure))}
        self.exchanges.append({"request": name, "payload": payload, **reply})
        return reply.get("result")

    async def write(self, name, epoch, child, **fields):
        await self.ask("children/" + name, {"epoch": epoch, "childId": child, **fields, "requestId": self.key()})
        return self.exchanges[-1]["payload"]["requestId"]

    async def test_capture(self):
        self.exchanges = []
        echo = await self.open_bound()
        answer = self.hold_child_questions()
        await self.prompt("SPAWN_EACH")  # One child waits for its model, the other asks to write a file.
        question = await asyncio.wait_for(self.question, 60)
        writer = question["toolCall"]["_meta"]["aelix/child"]["id"]
        listed = await self.ask("children/list", {})
        epoch = listed["epoch"]
        (held,) = {row["id"] for row in listed["children"]} - {writer}
        await self.ask("children/events", {"epoch": epoch, "childId": writer})
        self.exchanges.append({"permission": question})
        answer.set_result("allow-once")
        await self.ended(writer)
        await self.ask("children/list", {})
        await self.ask("children/events", {"epoch": epoch, "childId": writer})

        steer = await self.write("steer", epoch, held, text="Only check the table", mode="steer")
        await self.ask("requests/lookup", {"requestId": steer})
        await self.ask("requests/lookup", {"requestId": self.key()})
        await self.write("stop", epoch, held)
        await self.ended(held)
        await self.write("stop", epoch, held)
        await self.write("stop", epoch, "sub-000000000000")
        await self.write("steer", "0" * 32, held, text="Late", mode="steer")
        await self.ask("children/events", {"epoch": epoch, "childId": held})

        await self.until(lambda: self.notified("children/notice"))
        waiting = await self.ask("children/list", {})
        await self.ask("children/notices", waiting["notice"])
        await self.ask("children/list", {})
        self.save(echo)

    def save(self, echo):
        pushed = [{"method": event["method"], "payload": event["params"]["payload"]} for event in self.client.updates
                  if event.get("method", "").startswith(acp.PREFIX)]
        # The last child metadata of each `agent` card.
        cards = {update["toolCallId"]: update for update in self.updates()
                 if "aelix/subagents" in update.get("_meta", {})}
        captured = {"echo": echo, "exchanges": self.exchanges, "pushed": pushed, "cards": list(cards.values())}
        text = json.dumps(captured, ensure_ascii=False, indent=2).replace(str(self.root), "/workspace")
        OUTPUT.write_text(text + "\n", encoding="utf-8")


if __name__ == "__main__":
    unittest.main(argv=["captureAcp", "Capture.test_capture"])
