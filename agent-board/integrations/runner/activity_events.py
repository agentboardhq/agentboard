"""Compatibility entry point; canonical implementation ships inside the plugin."""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[1] / "codex-plugin" / "agentboard" / "runtime" / 'activity_events.py'
if __name__ == "__main__":
    runpy.run_path(str(_impl), run_name="__main__")
else:
    globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith("__")})
