"""Prepare separate direct-assistant state; never edit an existing worker configuration."""
import argparse
import json
import pathlib
import shutil


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--board-home", type=pathlib.Path, default=pathlib.Path.home()/".config/agentboard")
    parser.add_argument("--workspaces", type=pathlib.Path, default=pathlib.Path.home()/"Documents/AgentBoard-Assistants")
    parser.add_argument("--codex", default=shutil.which("codex"), required=False)
    args = parser.parse_args()
    if not args.codex or not pathlib.Path(args.codex).is_file():
        parser.error("Provide the installed Codex executable with --codex")
    root = args.board_home.resolve()/"direct-assistants"
    root.mkdir(exist_ok=True)
    config_path = root/"config.json"
    if config_path.exists():
        parser.error("Direct-assistant configuration already exists. Review it instead of overwriting.")
    workers = []
    for file in sorted(args.board_home.glob("codex-worker-*/worker.json")):
        source = json.loads(file.read_text(encoding="utf-8-sig"))
        agent = source["agent_id"]
        if agent != file.parent.name or not source.get("senders"):
            raise ValueError("Worker identity/explicit sender policy needs review: " + file.parent.name)
        workspace = args.workspaces.resolve()/agent
        workspace.mkdir(parents=True, exist_ok=True)
        readme = workspace/"README.md"
        if not readme.exists():
            readme.write_text("# " + agent + " workspace\n\nA fresh workspace for direct AgentBoard conversations.\nLegacy worker checkouts and schedules are separate.\n", encoding="utf-8")
        workers.append({"workerConfig":str(file.resolve()), "workspace":str(workspace),
            "stateDirectory":str(root/agent), "allowedPrincipals":source["senders"]})
    if not workers:
        parser.error("No configured codex-worker-* accounts found")
    config_path.write_text(json.dumps({"codexExecutable":str(pathlib.Path(args.codex).resolve()), "workers":workers},indent=2)+"\n", encoding="utf-8")
    print("Prepared " + str(len(workers)) + " direct assistants: " + str(config_path))
    print("Existing accounts, worker configuration, listeners and startup settings were not changed.")


if __name__ == "__main__": main()
