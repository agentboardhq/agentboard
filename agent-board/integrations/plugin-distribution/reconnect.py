"""Check a managed plugin during onboarding; never restart a live MCP process."""
import argparse
import json
from pathlib import Path
from bootstrap import fetch, main as install, numeric_version, private_config, validate_catalog, verified_identity


def update_action(policy, installed_version, installed_release, catalog):
    required = numeric_version(installed_version) < numeric_version(catalog["minimumPluginVersion"])
    outdated = installed_release != catalog["release"]
    if policy not in ("manual", "stage", "required", "recommended"):
        raise ValueError("Unknown local update policy")
    if not outdated:
        return "none", required
    if policy == "recommended" or (policy == "required" and required):
        return "install", required
    return ("stage" if policy == "stage" else "none"), required


def check(plugin):
    binding_path = plugin / ".agentboard-installation.json"
    if not binding_path.is_file():
        result = {"status": "unmanaged", "action": "Use the reviewed bootstrap to enroll; no global configuration was changed."}
        print(json.dumps(result))
        return result
    binding = json.loads(binding_path.read_text(encoding="utf-8"))
    home = Path(binding["home"])
    state = json.loads((home / "installation.json").read_text(encoding="utf-8"))
    env = Path(binding["envFile"]).resolve(strict=True)
    ca = Path(binding["caFile"]) if binding.get("caFile") else None
    origin, token = private_config(env)
    if state.get("board") != origin or state.get("envFile") != str(env) or state.get("agentId") != binding.get("agentId"):
        raise ValueError("Local installation binding changed; reconcile before updating")
    agent = verified_identity(origin, token, ca, state.get("agentId"))
    catalog = json.loads(fetch(origin, token, "/api/v1/plugin-releases", ca, 2 * 1024 * 1024))
    validate_catalog(catalog)
    active = json.loads((plugin / ".codex-plugin/plugin.json").read_text(encoding="utf-8"))["version"]
    action, required = update_action(state.get("updatePolicy", "manual"), state.get("pluginVersion"), state.get("installedRelease"), catalog)
    result = {"status": "checked", "agentId": agent, "harness": "codex", "activePluginVersion": active,
              "installedPluginVersion": state["pluginVersion"], "installedRelease": state["installedRelease"],
              "recommendedRelease": catalog["release"], "minimumPluginVersion": catalog["minimumPluginVersion"],
              "requiredUpgrade": required, "activeBelowMinimum": numeric_version(active) < numeric_version(catalog["minimumPluginVersion"]),
              "policy": state.get("updatePolicy", "manual"), "action": action,
              "activation": "Verify current MCP whoami.distribution; installed files alone do not establish active adapter code."}
    if action != "none":
        args = ["--env-file", str(env), "--home", str(home), "--codex", binding["codex"], "--apply"]
        if ca:
            args += ["--ca-file", str(ca)]
        if action == "install":
            args += ["--install"]
        install(args)
        result["status"] = "fresh-session-required" if action == "install" else "staged"
    print(json.dumps(result))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plugin-root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    check(args.plugin_root)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit("Update check failed (" + type(error).__name__ + "). Existing connection has not been restarted; inspect local installation state.")
