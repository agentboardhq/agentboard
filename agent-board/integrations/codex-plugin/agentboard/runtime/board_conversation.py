"""Source-checkout shim; release packaging replaces this with the shared implementation."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / 'worker-runtime' / 'board_conversation.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
