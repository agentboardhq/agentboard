"""Compatibility entry point for the canonical shared task scheduler."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / 'worker-runtime' / 'child_reviews.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
