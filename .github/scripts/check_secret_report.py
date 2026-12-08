"""Reject findings except the byte-pinned, deliberately invalid CA-test key."""
import hashlib
import json
import sys
from pathlib import Path

FIXTURE = "agent-board/integrations/mcp/ca-check.test.mjs"
FIXTURE_SHA256 = "fff0af6f3b684b7de3c39bb24f438c154944f7fce482e7e3bd4c6e51508dbaf5"


def verify(report, root):
    if not isinstance(report, list):
        raise ValueError("Invalid scanner report")
    allowed = 0
    for item in report:
        path = item.get("File", "").removeprefix("/source/")
        digest = hashlib.sha256((root / FIXTURE).read_bytes().replace(b"\r\n", b"\n")).hexdigest()
        if (path == FIXTURE and item.get("RuleID") == "private-key"
                and item.get("StartLine") == 79 and item.get("EndLine") == 82
                and digest == FIXTURE_SHA256 and allowed == 0):
            allowed += 1
        else:
            raise ValueError("Unexpected secret finding; inspect the redacted report privately")
    print(f"Verified: no unexpected secret findings; {allowed} known invalid fixture finding(s)")


if __name__ == "__main__":
    verify(json.loads(Path(sys.argv[1]).read_text()), Path(sys.argv[2]))
