"""Compatibility entry point; canonical implementation is the shared worker runtime.

The registry lives with the shared runtime, but resolution happens through sys.path, and
the plugin's entry points only ever put this directory on it. Without the shim a worker
started from scripts/worker.py could not import the table that tells it to run Codex.
"""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / "worker-runtime" / 'harnesses.py'
if __name__ == "__main__":
    runpy.run_path(str(_impl), run_name="__main__")
else:
    globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith("__")})
