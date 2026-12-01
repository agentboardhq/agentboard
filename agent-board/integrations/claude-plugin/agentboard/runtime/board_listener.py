"""Compatibility entry point; the canonical implementation is the shared worker runtime.

The Claude plugin's runtime directory is what goes on sys.path when a Claude worker starts, exactly as the
Codex plugin's does for Codex, so the shared modules must resolve from here by name. A shim, not a copy:
two copies of the listener are the drift harnesses.py exists to prevent.
"""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / 'worker-runtime' / 'board_listener.py'
if __name__ == '__main__':
    runpy.run_path(str(_impl), run_name='__main__')
else:
    globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
