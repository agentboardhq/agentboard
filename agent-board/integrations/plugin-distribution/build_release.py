"""Build credential-free, deterministic release artifacts for the board image.

The release catalog is image content, not a wiki page: only a reviewed deployment can
change executable downloads. Explicit source families avoid packaging private state.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import zipfile

FAMILIES = ("integrations/codex-plugin/agentboard", "integrations/worker-runtime", "integrations/mcp")
# Hosts can discover hooks/hooks.json without a manifest entry. Basic packages
# omit that directory so installing coordination tools cannot activate lifecycle code.
OMIT = {"__pycache__", "node_modules", ".git", "tests", "test-results", "hooks"}
SUFFIXES = {".py", ".mjs", ".json", ".md", ".svg", ".png", ".toml"}
def build(root, output):
    # The archive also carries shared runtime/bootstrap code outside the cached plugin root.
    license_text = (root / "LICENSE.md").read_bytes()
    payload = {"LICENSE.md": license_text, "integrations/plugin-distribution/bootstrap.py": (root / "integrations/plugin-distribution/bootstrap.py").read_bytes()}
    for family in FAMILIES:
        # Excluded dependency trees can contain host-incompatible links. Prune before touching
        # them; rejecting links remains mandatory for anything that can enter a release.
        for directory, dirs, files in os.walk(root / family, followlinks=False):
            dirs[:] = sorted(name for name in dirs if name not in OMIT)
            for name in dirs:
                if (Path(directory) / name).is_symlink():
                    raise ValueError("Release source must not contain symbolic links")
            for name in sorted(files):
                if name in OMIT:
                    continue
                path = Path(directory) / name
                if path.is_symlink():
                    raise ValueError("Release source must not contain symbolic links")
                if not path.is_file():
                    continue
                if path.suffix not in SUFFIXES and path.name != "Dockerfile":
                    continue
                rel = path.relative_to(root).as_posix()
                if path.name.startswith(".env") or "state" in path.parts or path.name.endswith(".local.json"):
                    raise ValueError("Private configuration is not release content")
                payload[rel] = path.read_bytes()
    for name in ("integrations/codex-plugin/agentboard/LICENSE.md", "integrations/mcp/LICENSE.md"):
        if payload.get(name) != license_text:
            raise ValueError("Release license copies must match LICENSE.md")
    # The viewer is shipped with the runtime; these browser assets are deliberately
    # enumerated rather than allowing arbitrary JavaScript from dependency trees.
    for name in ('live-view.html', 'live-view.js', 'render-markdown.js',
                 'vendor/marked.js', 'vendor/dompurify.js',
                 'vendor/marked.LICENSE', 'vendor/dompurify.LICENSE'):
        rel = 'integrations/codex-plugin/agentboard/assets/' + name
        path = root / rel
        if path.is_symlink():
            raise ValueError('Release source must not contain symbolic links')
        payload[rel] = path.read_bytes()
    payload["integrations/codex-plugin/agentboard/scripts/bootstrap.py"] = payload["integrations/plugin-distribution/bootstrap.py"]
    payload["integrations/codex-plugin/agentboard/scripts/check_update.py"] = (root / "integrations/plugin-distribution/reconnect.py").read_bytes()
    # Codex caches only the plugin root. Flatten shared runtime shims in the
    # released package so they do not reach outside that cache after installation.
    shared = root / "integrations/worker-runtime"
    for name in ("board_listener.py", "board_chat.py", "board_conversation.py", "board_activity.py", "task_policy.py", "child_reviews.py", "harnesses.py", "safe_detail.py", "worker_status.py", "supervisor.py"):
        payload["integrations/codex-plugin/agentboard/runtime/" + name] = (shared / name).read_bytes()
    mcp = "integrations/codex-plugin/agentboard/.mcp.json"
    if json.loads(payload[mcp]).get("mcpServers") != {}:
        raise ValueError("Release MCP configuration must be empty; bind credentials locally")
    manifest_path = "integrations/codex-plugin/agentboard/.codex-plugin/plugin.json"
    manifest = json.loads(payload[manifest_path])
    if "hooks" in manifest:
        raise ValueError("Basic connection packages must not activate hooks")
    digest = hashlib.sha256()
    for name, content in sorted(payload.items()):
        digest.update(name.encode() + b"\0" + content + b"\0")
    release = "codex-" + digest.hexdigest()[:20]
    manifest["version"] = manifest["version"].split("+")[0] + "+board." + release
    adapter_path = "integrations/mcp/package.json"
    adapter = json.loads(payload[adapter_path])
    adapter["agentboardDistribution"] = {"release": release, "pluginVersion": manifest["version"]}
    payload[adapter_path] = (json.dumps(adapter, indent=2) + "\n").encode()
    payload[manifest_path] = (json.dumps(manifest, indent=2) + "\n").encode()
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in sorted(payload.items()):
            info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
            info.external_attr = 0o100644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, content)
    data = buffer.getvalue()
    output.mkdir(parents=True, exist_ok=True)
    (output / (release + ".zip")).write_bytes(data)
    bootstrap = (root / "integrations/plugin-distribution/bootstrap.py").read_bytes()
    (output / "bootstrap.py").write_bytes(bootstrap)
    catalog = {
        "bootstrapSha256": hashlib.sha256(bootstrap).hexdigest(), "bootstrapPath": "/api/v1/plugin-releases/bootstrap",
        "schemaVersion": 1, "channel": "stable", "harness": "codex",
        "release": release, "pluginVersion": manifest["version"],
        "minimumPluginVersion": "0.1.0", "minimumClientProtocol": 1, "recommendedRelease": release,
        "downloadPath": "/api/v1/plugin-releases/" + release + "/package",
        "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data),
        "capabilities": ["board-mcp", "coordination-skills"],
        "prerequisites": ["Python 3.10+", "Docker", "Codex with local plugin support"],
        "activation": "Install through the host plugin manager, then verify in a fresh session.",
        "files": {name: hashlib.sha256(content).hexdigest() for name, content in sorted(payload.items())}
    }
    (output / "catalog.json").write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")
    return catalog

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.root.resolve(), args.output.resolve()), indent=2))
