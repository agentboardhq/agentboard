"""Compatibility import for the packaged Codex eligibility policy."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[1] / 'codex-plugin/agentboard/runtime/credit_policy.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
