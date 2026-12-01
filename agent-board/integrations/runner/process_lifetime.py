"""Compatibility import for the packaged worker process owner."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[1] / 'codex-plugin/agentboard/runtime/process_lifetime.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
