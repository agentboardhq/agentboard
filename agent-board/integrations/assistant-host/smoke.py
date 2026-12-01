"""Explicit, bounded real-account acceptance: three short turns per configured account.

No legacy listener or board task is started. Uses a separate smoke thread state so
the user's first conversation has no test messages in its context.
"""
import argparse
import pathlib
import time
import uuid
from host import Worker, read_json


def turn(worker, prompt):
    worker.start({"id":str(uuid.uuid4()),"newlyClaimed":True,"prompt":prompt})
    deadline = time.monotonic()+120
    deltas = 0
    while time.monotonic()<deadline:
        event = worker.rpc.events.get(timeout=30)
        if event.get("method") == "item/agentMessage/delta": deltas += 1
        worker.transcript.event(event,worker.thread_id,worker.turn_id)
        if worker.transcript.requests:
            raise RuntimeError("Smoke requested unexpected permissions; nothing was approved")
        if worker.transcript.status in ("completed","interrupted","failed"):
            if worker.transcript.status != "completed":
                raise RuntimeError(worker.transcript.error or worker.transcript.status)
            text = "\n".join(i["text"] for i in worker.transcript.items.values() if i["kind"]=="text")
            worker.current = worker.turn_id = worker.transcript = None
            return text,deltas
    raise TimeoutError("Smoke turn exceeded 120 seconds")


def main():
    parser=argparse.ArgumentParser();parser.add_argument("--config",required=True);args=parser.parse_args()
    config=read_json(args.config)
    for entry in config["workers"]:
        entry=dict(entry,stateDirectory=str(pathlib.Path(entry["stateDirectory"])/("smoke-"+uuid.uuid4().hex)))
        worker=Worker(entry,config["codexExecutable"])
        try:
            worker.connect()
            if not worker.connected: raise RuntimeError("Account needs sign-in")
            marker="fern-"+uuid.uuid4().hex[:8]
            text,deltas=turn(worker,"Reply with exactly this marker, without tools: "+marker)
            assert marker in text and deltas>0, "Real public streaming was not observed"
            worker.rpc.close();worker.thread_id=None;worker.connect()
            text,_=turn(worker,"What was the marker in my previous message? Reply with that marker only, without tools.")
            assert marker in text, "Conversation was not preserved across App Server restart"
            artifact = worker.workspace / ("acceptance-" + marker + ".txt")
            turn(worker, "Create a UTF-8 file named " + artifact.name + " in this workspace containing exactly " + marker + ". Use the file or command tools, then report completion.")
            assert artifact.read_text(encoding="utf-8-sig").strip() == marker, "Workspace write was not verified"
            print("Verified: "+worker.agent+" streamed text, resumed after restart, and wrote the requested workspace file.",flush=True)
        finally:
            worker.interrupt()
            if worker.rpc: worker.rpc.close()


if __name__ == "__main__": main()
