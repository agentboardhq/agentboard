"""Source-checkout entry point for the shared worker conversation transport."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[1] / 'worker-runtime' / 'board_conversation.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
