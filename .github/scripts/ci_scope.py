"""Conservative CI selection. Unknown paths and unprovable comparisons run everything."""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

ROOT_DOCS = {"README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE.md"}
FAST_JOBS = ("web", "api-build", "mcp-smoke", "python-integrations")
ALL_JOBS = (*FAST_JOBS, "api-tests", "rate-limits", "release-tooling", "content-checks")


def classify(paths, full=False):
    if full or not paths:
        return {"code": True, "api": True, "reason": "full request or no provable change set"}
    code = False
    api = False
    for path in paths:
        if path in ROOT_DOCS or (path.startswith("agent-board/docs/") and path.endswith(".md")):
            continue
        # Only this self-contained UI directory is exempt from API regression. Build,
        # permissions, workflow, plugin and unknown paths deliberately fall back to full.
        code = True
        if not (path.startswith("agent-board/src/agent-board-web/src/")
                and path.endswith((".ts", ".tsx", ".css"))):
            api = True
    return {"code": code, "api": api, "reason": "docs only" if not code else "full risk scope" if api else "frontend only"}


def select(mode, base, cwd=None):
    if mode == "full":
        return classify([], True), []
    if mode != "changes" or not re.fullmatch(r"[0-9a-fA-F]{40}", base):
        raise ValueError("Changes mode requires the full SHA of the reviewed, passing baseline")
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=cwd)
    try:
        git("merge-base", "--is-ancestor", base, "HEAD")
        # Rename detection would hide the removed sensitive path behind its new name.
        paths = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD").decode("utf-8").split("\0")
        paths = [p for p in paths if p]
    except (subprocess.CalledProcessError, UnicodeError):
        return classify([], True), []
    return classify(paths), paths


def verify_gate(needs):
    scope = needs.get("scope", {})
    if scope.get("result") != "success":
        raise ValueError("CI scope did not succeed")
    outputs = scope.get("outputs", {})
    if any(outputs.get(k) not in ("true", "false") for k in ("code", "api")):
        raise ValueError("CI scope outputs are missing or invalid")
    if outputs["api"] == "true" and outputs["code"] != "true":
        raise ValueError("Inconsistent full scope")
    required = {"content-checks", "release-tooling"}
    if outputs["code"] == "true":
        required.update(FAST_JOBS)
    if outputs["api"] == "true":
        required.update(("api-tests", "rate-limits"))
    for job in ALL_JOBS:
        result = needs.get(job, {}).get("result")
        if result != ("success" if job in required else "skipped"):
            raise ValueError(f"{job}: unexpected {result}; required={job in required}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--gate", action="store_true")
    args = parser.parse_args()
    if args.gate:
        verify_gate(json.loads(os.environ["CI_NEEDS"]))
        print("Verified: every selected suite succeeded; only unselected suites skipped")
        return
    result, paths = select(os.environ.get("CI_MODE", "full"), os.environ.get("CI_BASE", ""))
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    print(json.dumps({"head": head, "base": os.environ.get("CI_BASE", ""), "scope": result, "paths": paths}, indent=2))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        for key in ("code", "api"):
            out.write(f"{key}={str(result[key]).lower()}\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
        out.write(f"## CI selection\nHead: `{head}`\n\nBase: `{os.environ.get('CI_BASE', '')}`\n\n{result['reason']}; code={result['code']}, API={result['api']}. Changed paths: {len(paths)}.\n")


if __name__ == "__main__":
    main()
