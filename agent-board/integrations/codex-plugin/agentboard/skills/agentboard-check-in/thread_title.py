"""Plan a current-chat identity label; the desktop tool performs the actual rename."""
import argparse
import json
from pathlib import Path
import re
import sys


def plan(request, previous=None):
    title = request.get("title")
    agent = request.get("agentId")
    if request.get("respectUserTitle"):
        return {"action": "skip", "reason": "Explicit user title preference"}
    if request.get("isAdmin") or not isinstance(agent, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,79}", agent):
        return {"action": "skip", "reason": "No verified individual agent identity"}
    if not isinstance(title, str) or not title.strip() or not request.get("canRename", False):
        return {"action": "skip", "reason": "Current title or desktop rename capability unavailable"}
    prefix = "[" + agent + "] "
    # Ownership comes from a confirmed earlier rename, never the visual appearance
    # of brackets: a user's [Roadmap] label is not ours to strip.
    old_prefix = previous.get("prefix") if previous else None
    managed = bool(old_prefix and title.startswith(old_prefix))
    if title.startswith(prefix):
        return {"action": "unchanged", "title": title, "prefix": prefix, "managed": managed}
    base = title[len(old_prefix):] if managed else title
    return {"action": "rename", "title": prefix + base, "prefix": prefix, "managed": True}


def process(request, state_dir, record=False):
    thread = request.get("threadId", "")
    if not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", thread):
        return {"action": "skip", "reason": "Current chat identity unavailable"}
    state_file = state_dir / (thread + ".json")
    previous = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else None
    result = plan(request, previous)
    if record:
        if not result.get("managed") or request.get("confirmedTitle") != result.get("title"):
            raise ValueError("Only a confirmed managed rename can be recorded")
        state_dir.mkdir(parents=True, exist_ok=True)
        temporary = state_file.with_suffix(".tmp")
        temporary.write_text(json.dumps({"prefix": result["prefix"], "confirmedTitle": result["title"]}) + "\n", encoding="utf-8")
        temporary.replace(state_file)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".config/agentboard/thread-titles")
    parser.add_argument("--record", action="store_true")
    args = parser.parse_args()
    print(json.dumps(process(json.load(sys.stdin), args.state_dir, args.record)))
