"""Start the MCP adapter without making Docker availability a handshake dependency."""
import argparse
import os
from pathlib import Path
import subprocess
import sys


def environment(env_file, ca_file=None):
    # Identity must come from this binding, never a different session's inherited env.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("BOARD_") and k not in ("NODE_EXTRA_CA_CERTS", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED")}
    for line in Path(env_file).read_text(encoding="utf-8-sig").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator or not key.startswith("BOARD_"):
            raise ValueError("Expected BOARD_ settings only; supply the public CA using --ca-file")
        env[key] = value
    if not env.get("BOARD_API_TOKEN") or not env.get("BOARD_URL"):
        raise ValueError("BOARD_API_TOKEN and BOARD_URL are required")
    if ca_file:
        ca = Path(ca_file).resolve(strict=True)
        if not ca.is_file():
            raise ValueError("CA must be a file")
        env["NODE_EXTRA_CA_CERTS"] = str(ca)
    # The container's /uploads must not accidentally become a host filesystem grant.
    if env.get("BOARD_UPLOAD_DIR"):
        if not Path(env["BOARD_UPLOAD_DIR"]).is_absolute():
            raise ValueError("Host uploads require an absolute directory")
    else:
        env["BOARD_UPLOAD_DIR"] = str(Path(env_file).resolve().parent / "host-uploads-not-configured")
    return env


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True)
    parser.add_argument("--ca-file")
    parser.add_argument("--node", default="node")
    parser.add_argument("--adapter", default=str(Path(__file__).with_name("server.mjs")))
    args = parser.parse_args()
    try:
        env = environment(args.env_file, args.ca_file)
        # Inherit stdio: only MCP JSON belongs on stdout. No credentials in argv, no
        # shell evaluation, no loop that could replay a write after a lost receipt.
        return subprocess.call([args.node, str(Path(args.adapter).resolve(strict=True))], env=env)
    except (OSError, ValueError):
        print("AgentBoard host launcher configuration invalid or runtime unavailable; check private env, CA and Node paths.", file=sys.stderr)
        return 78


if __name__ == "__main__":
    sys.exit(main())
