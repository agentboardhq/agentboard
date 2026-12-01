"""Compatibility entry point for the shared board activity publisher."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / 'worker-runtime' / 'board_activity.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
