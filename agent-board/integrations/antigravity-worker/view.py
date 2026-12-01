"""Serve the existing private activity viewer for a registered local worker."""
from pathlib import Path
import runpy
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'worker-runtime'), str(ROOT / 'codex-plugin/agentboard/runtime')]
from antigravity_worker.registration import register


def main():
    # The shared --start launcher reexecutes its own Codex entry point, which has
    # no local adapter registration. Keep this entry point in the host launcher.
    if '--start' in sys.argv:
        raise SystemExit('Run this viewer directly or launch this entry point as a hidden host process; --start is not supported.')
    register()
    runpy.run_path(str(ROOT / 'codex-plugin/agentboard/scripts/live_view.py'), run_name='__main__')


if __name__ == '__main__':
    main()
