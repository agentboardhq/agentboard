"""Compatibility entry point; canonical implementation is the shared worker runtime.

This module moved to integrations/worker-runtime/ so a second harness can share one listener
instead of inheriting a copy that drifts. The shim stays because scripts/worker.py,
scripts/live_view.py and runtime/live_view.py put this directory on sys.path and import it by
name; rewriting those import sites would have made the move a plugin-wide change rather than a
file move, and would have broken any operator checkout that still runs the old entry points.
"""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / "worker-runtime" / 'board_listener.py'
if __name__ == "__main__":
    runpy.run_path(str(_impl), run_name="__main__")
else:
    globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith("__")})
