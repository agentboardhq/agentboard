"""Compatibility entry point for the shared worker runtime."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[1] / 'worker-runtime' / 'worker_status.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
