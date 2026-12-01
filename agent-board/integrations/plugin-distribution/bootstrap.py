"""Fetch a board release with private credentials and stage it without activating code.

Use --apply to download a verified immutable release. Installation is a separate,
explicit --install operation; a running session remains on its original code.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile

MAX_PACKAGE = 20 * 1024 * 1024
MAX_EXPANDED = 60 * 1024 * 1024
ALLOWED = {"board-mcp", "coordination-skills"}

class SetupError(ValueError):
    """A controlled diagnostic containing no credentials or server response text."""


def promote_stage(stage, destination):
    # Windows scanners can briefly hold newly verified files. Retry only the same
    # atomic promotion; copying over an existing release would lose immutability.
    for attempt in range(5):
        if destination.exists():
            raise SetupError('Release destination appeared during staging; nothing replaced')
        try:
            stage.rename(destination)
            return
        except OSError as error:
            if getattr(error, 'winerror', None) not in (5, 32, 33):
                raise
            if attempt == 4:
                raise SetupError('Verified release remains locked; close applications holding the staged files and retry. Installation was not changed.') from None
            time.sleep(0.1 * 2 ** attempt)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SetupError("Redirect refused; credentials stay on the configured board")

def private_config(path):
    values = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            if key in values:
                raise SetupError("Duplicate private configuration key")
            values[key] = value
    url = values.get("BOARD_URL", "").rstrip("/")
    parsed = urllib.parse.urlsplit(url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        raise SetupError("BOARD_URL must be an origin without credentials, query or path")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")):
        raise SetupError("Use verified HTTPS for a remote board")
    token = values.get("BOARD_API_TOKEN", "")
    if not token or "\n" in token or "\r" in token:
        raise SetupError("Private env file needs BOARD_API_TOKEN")
    return url, token

def fetch(origin, token, path, ca=None, limit=MAX_PACKAGE):
    if not (path.startswith("/api/v1/plugin-releases") or path == "/api/v1/whoami") or "?" in path or "#" in path or "\\" in path:
        raise SetupError("Invalid release route")
    context = ssl.create_default_context(cafile=str(ca) if ca else None)
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
    request = urllib.request.Request(origin + path, headers={"Authorization": "Bearer " + token})
    with opener.open(request, timeout=60) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise SetupError("Release response exceeds size limit")
    return data

def validate_catalog(catalog):
    if catalog.get("schemaVersion") != 1 or catalog.get("minimumClientProtocol", 999) > 1:
        raise SetupError("This release requires a newer bootstrap client")
    release = catalog.get("release", "")
    if not re.fullmatch(r"codex-[0-9a-f]{20}", release) or catalog.get("harness") != "codex" or catalog.get("channel") != "stable":
        raise SetupError("Unsupported release, harness or channel")
    if catalog.get("recommendedRelease") != release or catalog.get("downloadPath") != "/api/v1/plugin-releases/" + release + "/package":
        raise SetupError("Release route does not match catalog")
    if set(catalog.get("capabilities", [])) != ALLOWED:
        raise SetupError("Capability change requires operator review")
    if not isinstance(catalog.get("bytes"), int) or not 0 < catalog["bytes"] <= MAX_PACKAGE:
        raise SetupError("Invalid package size")
    if not re.fullmatch(r"[0-9a-f]{64}", catalog.get("sha256", "")) or not isinstance(catalog.get("files"), dict):
        raise SetupError("Invalid release checksums")
    return release

def unpack(data, catalog, target):
    validate_catalog(catalog)
    if len(data) != catalog["bytes"] or hashlib.sha256(data).hexdigest() != catalog["sha256"]:
        raise SetupError("Package integrity check failed")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if len(names) != len(set(n.lower() for n in names)) or set(names) != set(catalog["files"]):
            raise SetupError("Archive file set does not match manifest")
        if sum(e.file_size for e in entries) > MAX_EXPANDED:
            raise SetupError("Expanded package too large")
        # Validate the entire archive before writing any file. Windows path aliases
        # and ZIP symlinks are rejected, not normalized into a different destination.
        for e in entries:
            p = PurePosixPath(e.filename)
            if p.is_absolute() or any(c in ("", ".", "..") for c in e.filename.split("/")) or "\\" in e.filename or ":" in e.filename:
                raise SetupError("Unsafe archive path")
            if any(c.endswith((" ", ".")) or c.split(".")[0].upper() in {"CON","PRN","AUX","NUL",*(f"COM{i}" for i in range(1,10)),*(f"LPT{i}" for i in range(1,10))} for c in p.parts):
                raise SetupError("Unsafe Windows archive path")
            if stat.S_ISLNK(e.external_attr >> 16) or e.is_dir():
                raise SetupError("Archive links/directories are not release files")
            content = archive.read(e)
            if hashlib.sha256(content).hexdigest() != catalog["files"][e.filename]:
                raise SetupError("File integrity check failed")
        for e in entries:
            path = target.joinpath(*PurePosixPath(e.filename).parts)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(archive.read(e))

def verify_staged_files(target, catalog, binding):
    # A saved catalog proves what was downloaded, not what still exists on disk.
    # Recheck before running Docker or the host; only our deterministic local binding
    # may differ from the distributed file. This does not isolate a hostile local OS user.
    mcp = "integrations/codex-plugin/agentboard/.mcp.json"
    binding_bytes = (json.dumps(binding, indent=2) + "\n").replace("\n", os.linesep).encode("utf-8")
    binding_hash = hashlib.sha256(binding_bytes).hexdigest()
    local_files = {"verified-catalog.json", "integrations/codex-plugin/agentboard/.agentboard-installation.json"}
    for directory, dirs, files in os.walk(target, followlinks=False):
        for name in dirs + files:
            path = Path(directory) / name
            if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
                raise SetupError("Staged release contains a link; re-stage the release")
        for name in files:
            relative = (Path(directory) / name).relative_to(target).as_posix()
            if relative not in catalog["files"] and relative not in local_files:
                raise SetupError("Staged release contains an unexpected file; re-stage the release")
    for name, expected in catalog["files"].items():
        path = target.joinpath(*PurePosixPath(name).parts)
        if path.is_symlink() or not path.is_file():
            raise SetupError("Staged release file is missing or linked; re-stage the release")
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != expected and not (name == mcp and actual == binding_hash):
            raise SetupError("Staged release file changed; re-stage the release")


def write_json(path, value):
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    temp.replace(path)

def numeric_version(value):
    match = re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z.-]+)?", value or "")
    if not match:
        raise SetupError("Unsupported plugin version; review compatibility manually")
    return tuple(int(x) for x in match.groups())


def verified_identity(origin, token, ca, expected=None):
    identity = json.loads(fetch(origin, token, "/api/v1/whoami", ca, 1024 * 1024))
    agent = identity.get("agentId")
    if not isinstance(agent, str) or not agent or identity.get("isAdmin") or identity.get("pending"):
        raise SetupError("Installation requires an approved per-agent identity")
    if expected and agent != expected:
        raise SetupError("Credential identity changed; explicitly re-onboard with a separate installation")
    return agent


def docker_route(origin, network, board_url):
    if not network and not board_url:
        return []
    # Local bootstrap and the container need different routes to the same board.
    # Require both explicitly: guessing a network could send credentials elsewhere.
    if (not network or not board_url or network in ("host", "none", "bridge")
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", network)):
        raise SetupError("Specify both a private Docker network and its board URL")
    host = urllib.parse.urlsplit(origin)
    target = urllib.parse.urlsplit(board_url)
    if host.scheme != "http" or host.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise SetupError("Private Docker routing is only supported for a loopback HTTP bootstrap")
    if (target.scheme != "http" or not target.hostname or target.username or target.password
            or target.query or target.fragment or target.path not in ("", "/")
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", target.hostname)):
        raise SetupError("Docker board URL must be an HTTP origin on the selected private network")
    # Validate the port before persisting the route; urlsplit otherwise defers this check.
    target.port
    return ["--network", network, "-e", "BOARD_URL=" + board_url.rstrip("/")]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True, type=Path)
    parser.add_argument("--ca-file", type=Path)
    parser.add_argument("--home", required=True, type=Path, help="Dedicated private installation directory")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--install", action="store_true", help="Explicitly build adapter and invoke Codex plugin manager")
    parser.add_argument("--codex")
    parser.add_argument("--docker-network", help="Explicit existing private network for a loopback board")
    parser.add_argument("--docker-board-url", help="That same board's HTTP origin inside the private network")
    parser.add_argument("--update-policy", choices=("manual", "stage", "required", "recommended"))
    parser.add_argument("--rollback", action="store_true", help="Reinstall the retained previous release")
    args = parser.parse_args(argv)
    if args.rollback and not (args.install and args.apply):
        parser.error("--rollback requires --apply --install")
    if args.install and not args.apply:
        parser.error("--install requires --apply")
    env = args.env_file.resolve(strict=True)
    ca = args.ca_file.resolve(strict=True) if args.ca_file else None
    home = args.home.resolve()
    state_file = home / "installation.json"
    state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    if not ca and state.get("caFile"):
        ca = Path(state["caFile"]).resolve(strict=True)
    args.codex = args.codex or state.get("codex", "codex")
    if home == env or home in env.parents or (ca and (home == ca or home in ca.parents)):
        parser.error("Keep credentials and CA outside the release installation directory")
    origin, token = private_config(env)
    network = args.docker_network or state.get("dockerNetwork")
    docker_url = args.docker_board_url or state.get("dockerBoardUrl")
    route = docker_route(origin, network, docker_url)
    if args.install and not route and urllib.parse.urlsplit(origin).hostname in ("localhost", "127.0.0.1", "::1"):
        raise SetupError("A loopback board needs --docker-network and --docker-board-url for its container adapter")
    if state and (network != state.get("dockerNetwork") or docker_url != state.get("dockerBoardUrl")):
        raise SetupError("Docker route changed; explicitly re-onboard with a separate installation")
    catalog = json.loads(fetch(origin, token, "/api/v1/plugin-releases", ca, 2 * 1024 * 1024))
    release = validate_catalog(catalog)
    if state and (state.get("board") != origin or state.get("envFile") != str(env)):
        parser.error("Installation belongs to another board or identity; use a separate home")
    agent = verified_identity(origin, token, ca, state.get("agentId"))
    policy = args.update_policy or state.get("updatePolicy", "manual")
    if args.rollback:
        previous_release = state.get("previousRelease", "")
        if not re.fullmatch(r"codex-[0-9a-f]{20}", previous_release or ""):
            parser.error("No previous release recorded")
        previous = json.loads((home / previous_release / "verified-catalog.json").read_text(encoding="utf-8"))
        validate_catalog(previous)
        if numeric_version(previous["pluginVersion"]) < numeric_version(catalog["minimumPluginVersion"]):
            parser.error("Previous release is below the board's required version")
        catalog, release = previous, previous_release
    print(json.dumps({"agentId": agent, "updatePolicy": policy, "recommended": release, "installed": state.get("installedRelease"),
                      "minimumPluginVersion": catalog.get("minimumPluginVersion"),
                      "activation": "A fresh session must verify active version and whoami"}))
    if not args.apply:
        return
    home.mkdir(parents=True, exist_ok=True)
    # Exclusive creation also works on Windows. An abandoned lock is visible rather
    # than risking two installers changing the same marketplace simultaneously.
    lock = home / ".update.lock"
    fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    try:
        destination = home / release
        if not destination.exists():
            data = fetch(origin, token, catalog["downloadPath"], ca)
            with tempfile.TemporaryDirectory(prefix=".stage-", dir=home) as tmp:
                stage = Path(tmp) / release
                stage.mkdir()
                unpack(data, catalog, stage)
                write_json(stage / "verified-catalog.json", catalog)
                promote_stage(stage, destination)
        else:
            previous = json.loads((destination / "verified-catalog.json").read_text())
            if previous.get("sha256") != catalog["sha256"] or previous.get("files") != catalog["files"]:
                raise SetupError("Immutable release changed; refusing replacement")
        docker_args = ["run", "--rm", "-i"]
        if ca:
            docker_args += ["-v", str(ca) + ":/board-ca.crt:ro", "-e", "NODE_EXTRA_CA_CERTS=/board-ca.crt"]
        image = "agentboard-mcp:" + release
        docker_args += ["--env-file", str(env), *route, image]
        binding = {"mcpServers": {"agentboard": {"command": "docker", "args": docker_args}}}
        verify_staged_files(destination, catalog, binding)
        if not args.install:
            print("Verified package staged. Nothing installed or activated.")
            return
        if state.get("installedRelease") == release:
            if args.update_policy is not None:
                write_json(state_file, {**state, "updatePolicy": policy})
            print("Already installed; no build or install needed. Verify active session separately.")
            return
        if state.get("installedRelease"):
            installed_config = home / state["installedRelease"] / "integrations/codex-plugin/agentboard/.mcp.json"
            if not state.get("mcpConfigSha256") or hashlib.sha256(installed_config.read_bytes()).hexdigest() != state["mcpConfigSha256"]:
                raise SetupError("Local MCP configuration changed or predates managed updates; reconcile it before updating. Nothing was overwritten.")
        plugin = destination / "integrations/codex-plugin/agentboard"
        mcp = plugin / ".mcp.json"
        write_json(plugin / ".agentboard-installation.json", {"home": str(home), "envFile": str(env),
            "caFile": str(ca) if ca else None, "codex": args.codex, "agentId": agent})
        write_json(mcp, binding)
        marketplace_name = "agentboard-" + hashlib.sha256(str(home).encode()).hexdigest()[:12]
        market = home / ".agents/plugins"
        market.mkdir(parents=True, exist_ok=True)
        marketplace_file = market / "marketplace.json"
        old_marketplace = marketplace_file.read_bytes() if marketplace_file.exists() else None
        marketplace = {"name": marketplace_name,
            "interface": {"displayName": "AgentBoard releases"},
            "plugins": [{"name": "agentboard", "source": {"source": "local", "path": "./" + release + "/integrations/codex-plugin/agentboard"},
                         "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"}, "category": "Productivity"}]}
        subprocess.run(["docker", "build", "-t", image, str(destination / "integrations/mcp")], check=True)
        # Keep the registered root stable. Updating its published plugin source is
        # different from registering the same marketplace name at a new root.
        write_json(marketplace_file, marketplace)
        try:
            if not state.get("marketplace"):
                subprocess.run([args.codex, "plugin", "marketplace", "add", str(home)], check=True)
            subprocess.run([args.codex, "plugin", "add", "agentboard@" + marketplace_name], check=True)
        except Exception:
            if old_marketplace is None:
                marketplace_file.unlink(missing_ok=True)
            else:
                marketplace_file.write_bytes(old_marketplace)
            raise
        write_json(state_file, {"board": origin, "envFile": str(env), "installedRelease": release,
            "previousRelease": state.get("installedRelease"), "pluginVersion": catalog["pluginVersion"],
            "activation": "fresh-session-required",
            "marketplace": marketplace_name, "agentId": agent, "updatePolicy": policy,
            "caFile": str(ca) if ca else None, "codex": args.codex,
            "dockerNetwork": network, "dockerBoardUrl": docker_url,
            "mcpConfigSha256": hashlib.sha256(mcp.read_bytes()).hexdigest()})
        print("Installed. Start a fresh session and verify whoami/version. Previous release retained for rollback.")
    finally:
        lock.unlink()

if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Network exception strings can contain server text. Report the class only;
        # neither a token nor untrusted server response belongs in setup transcripts.
        detail = str(error) if isinstance(error, SetupError) else type(error).__name__
        raise SystemExit("Setup failed: " + detail + ". Recorded installation state was retained; a failed host install may need reconciliation before retrying.")
