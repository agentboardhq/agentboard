"""Compatibility import of the worker process owner, which today ships in the Codex plugin.

It is harness-neutral -- a Job object on Windows, a process group elsewhere -- and belongs in the shared
worker runtime; moving it means rewriting the Codex plugin's imports, which is its own reviewed change.
Until then a Claude-only checkout still needs the Codex plugin directory beside this one. run_path keeps
__file__ pointing at the real module, so its --gate bootstrap re-executes that file and not this shim.
"""
from pathlib import Path
import runpy

_impl = Path(__file__).resolve().parents[3] / 'codex-plugin' / 'agentboard' / 'runtime' / 'process_lifetime.py'
globals().update({k: v for k, v in runpy.run_path(str(_impl)).items() if not k.startswith('__')})
